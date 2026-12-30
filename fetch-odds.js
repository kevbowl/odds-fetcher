const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { execFileSync } = require('node:child_process');
const { artifactDigest, buildPublication, readPublicationEntries } = require('./publication-order');

const ODDS_API_KEY = process.env.ODDS_API_KEY;
const ODDS_API_SPORTS_URL = 'https://api.the-odds-api.com/v4/sports/';
const ODDS_DIR = 'odds';
const DEFAULT_REGIONS = 'us';
const POLYMARKET_BOOKMAKER_KEY = 'polymarket';
const GAMMA_API_BASE = 'https://gamma-api.polymarket.com';
const GAMMA_EVENTS_PAGE_SIZE = 100;
const GAMMA_EVENTS_MAX_PAGES = 20;
const GAMMA_MATCH_WINDOW_MS = 6 * 60 * 60 * 1000;
const GAMMA_PRIMARY_SLUG = /^[a-z0-9]+-[a-z0-9]+-[a-z0-9]+-\d{4}-\d{2}-\d{2}$/;
const parsedOddsApiTimeoutMs = Number.parseInt(
  process.env.ODDS_API_TIMEOUT_MS || '15000',
  10
);
const ODDS_API_TIMEOUT_MS = Number.isFinite(parsedOddsApiTimeoutMs)
  ? Math.max(parsedOddsApiTimeoutMs, 1000)
  : 15000;
const parsedQuotaReserveCredits = Number.parseInt(
  process.env.ODDS_API_QUOTA_RESERVE_CREDITS || '20',
  10
);
const QUOTA_RESERVE_CREDITS = Number.isFinite(parsedQuotaReserveCredits)
  ? Math.max(parsedQuotaReserveCredits, 0)
  : 20;
const NFL_REGULAR_SPORT_KEY = 'americanfootball_nfl';
const NFL_PRESEASON_SPORT_KEY = 'americanfootball_nfl_preseason';
const MLB_SPORT_KEY = 'baseball_mlb';
const KBO_SPORT_KEY = 'baseball_kbo';
const MLB_TIME_ZONE = 'America/New_York';
const KBO_TIME_ZONE = 'Asia/Seoul';
const BASEBALL_WINDOW_START_BUFFER_HOURS = 2;
const BASEBALL_WINDOW_END_DAYS = 2;
const BASEBALL_EVENT_ID_BATCH_SIZE = 50;
const BASEBALL_EVENT_WINDOW_SPORTS = {
  [MLB_SPORT_KEY]: {
    timeZone: MLB_TIME_ZONE,
    debugPrefix: 'mlb',
    slateLabel: 'NY slate window'
  },
  [KBO_SPORT_KEY]: {
    timeZone: KBO_TIME_ZONE,
    debugPrefix: 'kbo',
    slateLabel: 'Korea slate window'
  }
};
const SOURCE_RETRACTION_MANIFEST_PATH = path.join(__dirname, 'retractions', 'source-event-retractions.json');

// Retractions are an auditable source correction, not a fuzzy matching rule.
// Each entry names one immutable provider event identity and the complete
// identity it was observed with. A recycled provider ID is refused rather
// than silently suppressed.
function loadSourceEventRetractions(fileSystem = fs, manifestPath = SOURCE_RETRACTION_MANIFEST_PATH) {
  const manifest = JSON.parse(fileSystem.readFileSync(manifestPath, 'utf8'));
  if (manifest?.schemaVersion !== 'odds-source-event-retractions-v1' ||
      !Array.isArray(manifest.retractions) || manifest.retractions.length > 64) {
    throw new Error('Invalid source-event retractions manifest');
  }
  const ids = new Map();
  manifest.retractions.forEach(retraction => {
    if (!retraction || typeof retraction !== 'object' ||
        !['eventId', 'sportKey', 'homeTeam', 'awayTeam', 'commenceTime'].every(
          field => typeof retraction[field] === 'string' && retraction[field].length > 0) ||
        !Number.isFinite(Date.parse(retraction.commenceTime)) ||
        !Array.isArray(retraction.retiredSourceIdentities) ||
        retraction.retiredSourceIdentities.length > 8 ||
        (retraction.historicalObservationOnly === true &&
          (retraction.reason !== 'historical-odds-observation-withdrawn' ||
           !/^[0-9a-f]{40}$/.test(retraction.originalSourceCommitSha || '') ||
           !/^[0-9a-f]{64}$/.test(retraction.originalSourceArtifactSha256 || ''))) ||
        (retraction.historicalObservationOnly !== undefined && retraction.historicalObservationOnly !== true) ||
        retraction.retiredSourceIdentities.some(retired =>
          !retired || typeof retired.commenceTime !== 'string' ||
          !Number.isFinite(Date.parse(retired.commenceTime)))) {
      throw new Error('Invalid source-event retraction identity');
    }
    const key = `${retraction.sportKey}:${retraction.eventId}`;
    const prior = ids.get(key) || [];
    if (prior.some(existing =>
      existing.historicalObservationOnly !== true || retraction.historicalObservationOnly !== true ||
      existing.homeTeam !== retraction.homeTeam || existing.awayTeam !== retraction.awayTeam ||
      existing.commenceTime !== retraction.commenceTime ||
      existing.originalSourceCommitSha === retraction.originalSourceCommitSha)) {
      throw new Error('Duplicate source-event retraction identity');
    }
    prior.push(retraction);
    ids.set(key, prior);
  });
  return Object.freeze(manifest.retractions.map(Object.freeze));
}

const SOURCE_EVENT_RETRACTIONS = loadSourceEventRetractions();

function filterRetractedSourceEvents(sportKey, games, retractions = SOURCE_EVENT_RETRACTIONS) {
  if (!Array.isArray(games)) throw new Error('Invalid source-event collection');
  const retractionsById = new Map(
    retractions
      // Historical-only evidence names one old tape entry. A later live row
      // must still be published and independently matched to its fixture.
      .filter(retraction => retraction.sportKey === sportKey && retraction.historicalObservationOnly !== true)
      .map(retraction => [retraction.eventId, retraction])
  );
  return games.filter(game => {
    const retraction = retractionsById.get(game?.id);
    if (!retraction) return true;
    if (game.sport_key !== retraction.sportKey ||
        game.home_team !== retraction.homeTeam ||
        game.away_team !== retraction.awayTeam ||
        game.commence_time !== retraction.commenceTime) {
      throw new Error(`Refusing to retract reused source event identity: ${game?.id || '(missing)'}`);
    }
    return false;
  });
}
// Gamma /sports game series. Women's college basketball (10471), women's
// Champions League (11240), and March Madness (39) are different competitions
// and are intentionally absent.
const GAMMA_SERIES_BY_SPORT_KEY = {
  soccer_fifa_world_cup: '11433',
  soccer_epl: '10188',
  soccer_spain_la_liga: '10193',
  soccer_uefa_champs_league: '10204',
  [NFL_REGULAR_SPORT_KEY]: '12185',
  [NFL_PRESEASON_SPORT_KEY]: '12185',
  americanfootball_ncaaf: '12756',
  basketball_wnba: '10105',
  basketball_ncaab: '10470',
  basketball_nba: '10345',
  icehockey_nhl: '10346',
  [MLB_SPORT_KEY]: '3',
  [KBO_SPORT_KEY]: '10370'
};

// Baseline cadence. One external dispatch per minute also serves pregame slots.
// The Odds API bills 1 credit per market, per region, per
// request (World Cup h2h,totals x us = 2 credits). Polymarket is read from
// Gamma for free and does not add Odds API credits.
const RUN_EVERY_MIN = 5;

// Per-sport config. See README "Scheduling and quota" for the gating model.
//   season: seasonMonths (recurring, 1-12, wraps year-end) or window {start,end}
//   cadence: fetchEveryMinutes (min minutes between fetches)
//   markets/regions determine the estimated Odds API credit cost. Polymarket
//   is merged from Gamma and is not part of that estimate.
const SPORTS = [
  {
    sport: 'FIFA World Cup', sportKey: 'soccer_fifa_world_cup', fileName: 'worldcup',
    markets: 'h2h,totals',
    regions: DEFAULT_REGIONS,
    window: { start: '2026-06-07T00:00:00Z', end: '2026-07-20T00:00:00Z' },
    fetchEveryMinutes: 5,
  },
  {
    // Same soccer profile as World Cup: three-way h2h (home/away/Draw) + totals.
    // Dedicated epl.json so this feed is never mixed with worldcup.json.
    sport: 'epl', sportKey: 'soccer_epl', fileName: 'epl',
    markets: 'h2h,totals',
    regions: DEFAULT_REGIONS,
    seasonMonths: [8, 9, 10, 11, 12, 1, 2, 3, 4, 5], // Aug - May
    fetchEveryMinutes: 5,
  },
  {
    // Spanish club soccer uses the same three-way h2h + totals contract as EPL.
    // Keep its immutable source artifact separate from EPL and World Cup.
    sport: 'laliga', sportKey: 'soccer_spain_la_liga', fileName: 'laliga',
    markets: 'h2h,totals',
    regions: DEFAULT_REGIONS,
    seasonMonths: [8, 9, 10, 11, 12, 1, 2, 3, 4, 5], // Aug - May
    fetchEveryMinutes: 5,
  },
  {
    // Men's Champions League only. h2h is the 90-minute three-way market and
    // keeps Draw. Totals are 90 minutes plus stoppage. One file, one sport key.
    // Do not request spreads, extra time, penalties, or to-advance (to_qualify).
    sport: 'ucl', sportKey: 'soccer_uefa_champs_league', fileName: 'ucl',
    markets: 'h2h,totals',
    regions: DEFAULT_REGIONS,
    // 1 Aug through 6 Jun UTC. end is exclusive, so 6 June is fetched and 7 June is not.
    seasonWindow: {
      start: { month: 8, day: 1 },
      end: { month: 6, day: 7 }
    },
    fetchEveryMinutes: 5,
  },
  {
    sport: 'NFL', sportKey: NFL_REGULAR_SPORT_KEY, fileName: 'nfl',
    preseasonSportKey: NFL_PRESEASON_SPORT_KEY,
    preseasonFallbackWindow: {
      start: { month: 8, day: 1 },
      end: { month: 9, day: 10 }
    },
    markets: 'h2h,spreads,totals',
    regions: DEFAULT_REGIONS,
    seasonMonths: [8, 9, 10, 11, 12, 1, 2], // Aug - Feb
    fetchEveryMinutes: 5,
  },
  {
    sport: 'NCAA Football', sportKey: 'americanfootball_ncaaf', fileName: 'ncaaf',
    markets: 'h2h,spreads,totals',
    regions: DEFAULT_REGIONS,
    seasonMonths: [8, 9, 10, 11, 12, 1], // Aug - Jan
    fetchEveryMinutes: 5,
  },
  {
    sport: 'WNBA', sportKey: 'basketball_wnba', fileName: 'wnba',
    markets: 'h2h,spreads,totals',
    regions: DEFAULT_REGIONS,
    seasonMonths: [5, 6, 7, 8, 9, 10], // May - Oct
    fetchEveryMinutes: 5,
  },
  {
    sport: 'NHL', sportKey: 'icehockey_nhl', fileName: 'nhl',
    markets: 'h2h,spreads,totals',
    regions: DEFAULT_REGIONS,
    seasonMonths: [9, 10, 11, 12, 1, 2, 3, 4, 5, 6],
    fetchEveryMinutes: 5,
  },
  {
    sport: 'NBA', sportKey: 'basketball_nba', fileName: 'nba',
    preseasonSportKey: 'basketball_nba_preseason',
    // Only provider-listed preseason is collected; there is no guessed window.
    markets: 'h2h,spreads,totals',
    regions: DEFAULT_REGIONS,
    seasonMonths: [9, 10, 11, 12, 1, 2, 3, 4, 5, 6],
    fetchEveryMinutes: 5,
  },
  {
    // Men's Division I only. h2h is two-way. One file, one sport key.
    // Do not add a preseason or championship-futures key to odds/ncaab.json.
    sport: 'ncaab', sportKey: 'basketball_ncaab', fileName: 'ncaab',
    markets: 'h2h,spreads,totals',
    regions: DEFAULT_REGIONS,
    // 31 Oct through 7 Apr UTC. end is exclusive. Opening night is 1 Nov,
    // and that game is already listed the day before. The 5 Apr US tip falls on 6 Apr UTC.
    seasonWindow: {
      start: { month: 10, day: 31 },
      end: { month: 4, day: 8 }
    },
    fetchEveryMinutes: 5,
  },
  {
    sport: 'MLB', sportKey: MLB_SPORT_KEY, fileName: 'mlb',
    markets: 'h2h,spreads,totals',
    regions: DEFAULT_REGIONS,
    seasonMonths: [3, 4, 5, 6, 7, 8, 9, 10], // Mar - Oct
    estimatedPaidRequests: 2,
    fetchEveryMinutes: 5,
  },
  {
    sport: 'KBO', sportKey: KBO_SPORT_KEY, fileName: 'kbo',
    markets: 'h2h,spreads,totals',
    regions: DEFAULT_REGIONS,
    seasonMonths: [3, 4, 5, 6, 7, 8, 9, 10, 11], // Mar - Nov
    estimatedPaidRequests: 2,
    fetchEveryMinutes: 5,
  },
];

function countCsvValues(value) {
  return String(value || '')
    .split(',')
    .map(v => v.trim())
    .filter(Boolean)
    .length;
}

// Public tape stores core executable odds, not arbitrary provider payloads.
// Keep provider identities and timestamps intact; unknown nested content is
// deliberately excluded before any of the three publication paths writes.
function serializeCoreOdds(games) {
  if (!Array.isArray(games) || games.length > 4096) {
    throw new Error('Invalid core odds event collection');
  }
  const fields = (value, names) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Invalid core odds object');
    }
    return Object.fromEntries(names
    .filter(name => value?.[name] != null)
    .map(name => {
      const item = value[name];
      if ((typeof item !== 'string' && typeof item !== 'number')
          || (typeof item === 'number' && !Number.isFinite(item))
          || (typeof item === 'string' && Buffer.byteLength(item, 'utf8') > 2048)) {
        throw new Error(`Invalid core odds field: ${name}`);
      }
      return [name, item];
    }));
  };
  const children = (value, name, project) => {
    if (value?.[name] == null) return {};
    const maximum = { bookmakers: 128, markets: 32, outcomes: 128 }[name];
    if (!Array.isArray(value[name]) || value[name].length > maximum) {
      throw new Error(`Invalid core odds collection: ${name}`);
    }
    return { [name]: value[name].map(project) };
  };
  const json = JSON.stringify(games.map(game => ({
    ...fields(game, ['id', 'sport_key', 'sport_title', 'commence_time', 'home_team', 'away_team']),
    ...children(game, 'bookmakers', book => ({
      ...fields(book, ['key', 'title', 'last_update', 'sid']),
      ...children(book, 'markets', market => ({
        ...fields(market, ['key', 'last_update', 'sid']),
        ...children(market, 'outcomes', outcome =>
          fields(outcome, ['name', 'price', 'point', 'description', 'sid']))
      }))
    }))
  })), null, 2);
  if (Buffer.byteLength(json, 'utf8') > 8 * 1024 * 1024) {
    throw new Error('Core odds publication exceeds 8 MiB');
  }
  return json;
}

// Publish only a complete validated document. A failed write or rename leaves
// the previous file intact; temporary core documents are cleaned after errors.
function writeFileAtomically(filePath, contents, fileSystem = fs) {
  // Keep crash leftovers outside odds/: the collector workflow stages that directory.
  const temporary = path.join(path.dirname(path.dirname(filePath)),
    `.odds-publication-${process.pid}-${randomUUID()}.tmp`);
  try {
    fileSystem.writeFileSync(temporary, contents, { encoding: 'utf8', flag: 'wx' });
    fileSystem.renameSync(temporary, filePath);
  } finally {
    if (fileSystem.existsSync(temporary)) fileSystem.unlinkSync(temporary);
  }
}

function estimateCredits(sport) {
  const paidRequests = (sport.includeRegularSeason === false ? 0 : (sport.estimatedPaidRequests || 1))
    + (sport.includePreseason ? 1 : 0);
  return countCsvValues(sport.markets || 'h2h')
    * countCsvValues(sport.regions || DEFAULT_REGIONS)
    * paidRequests;
}

function readNumberHeader(headers, name) {
  const raw = headers?.[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseQuotaHeaders(headers) {
  const remaining = readNumberHeader(headers, 'x-requests-remaining');
  const used = readNumberHeader(headers, 'x-requests-used');
  const last = readNumberHeader(headers, 'x-requests-last');
  if (remaining === null && used === null && last === null) return null;
  return { remaining, used, last };
}

function parseAvailableSportKeys(sportsData) {
  if (!Array.isArray(sportsData)) return null;
  return new Set(
    sportsData
      .filter(sport => sport?.key && sport.active !== false)
      .map(sport => sport.key)
  );
}

function monthDayValue({ month, day }) {
  return month * 100 + day;
}

function isPreseasonActive(sport, availableSportKeys, now = new Date()) {
  if (!sport.preseasonSportKey) return false;

  // The no-cost /sports response is the strongest signal: by default it lists
  // sports that are currently offered. An empty Set is known availability with
  // no preseason feed; null means the availability request failed.
  if (availableSportKeys instanceof Set) {
    return availableSportKeys.has(sport.preseasonSportKey);
  }

  const fallback = sport.preseasonFallbackWindow;
  if (!fallback) return false;
  const current = monthDayValue({
    month: now.getUTCMonth() + 1,
    day: now.getUTCDate()
  });
  return current >= monthDayValue(fallback.start)
    && current < monthDayValue(fallback.end);
}

function resolveSeasonFeeds(sport, availableSportKeys, now = new Date()) {
  const includePreseason = isPreseasonActive(sport, availableSportKeys, now);
  // The catalog lists currently offered feeds. During a preseason-only window,
  // an unlisted regular feed is not a required publication dependency. Do not
  // assume an inactive /odds endpoint returns [] rather than 404.
  const includeRegularSeason = !includePreseason
    || !(availableSportKeys instanceof Set)
    || availableSportKeys.has(sport.sportKey);
  return { ...sport, includePreseason, includeRegularSeason };
}

function getZonedParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const values = {};
  formatter.formatToParts(date).forEach(part => {
    if (part.type !== 'literal') values[part.type] = part.value;
  });
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day),
    hour: Number(values.hour),
    minute: Number(values.minute),
    second: Number(values.second)
  };
}

function getTimeZoneOffsetMs(date, timeZone) {
  const parts = getZonedParts(date, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  return asUtc - date.getTime();
}

function zonedTimeToUtcDate({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, second);
  const firstOffset = getTimeZoneOffsetMs(new Date(utcGuess), timeZone);
  const firstDate = new Date(utcGuess - firstOffset);
  const secondOffset = getTimeZoneOffsetMs(firstDate, timeZone);
  return secondOffset === firstOffset
    ? firstDate
    : new Date(utcGuess - secondOffset);
}

function addDaysToPlainDate({ year, month, day }, days) {
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate()
  };
}

function formatOddsApiIso(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function buildBaseballEventWindow(timeZone, now = new Date()) {
  const today = getZonedParts(now, timeZone);
  const todayDate = { year: today.year, month: today.month, day: today.day };
  const endDate = addDaysToPlainDate(todayDate, BASEBALL_WINDOW_END_DAYS);
  const todayStartUtc = zonedTimeToUtcDate(todayDate, timeZone);
  const windowEndUtc = zonedTimeToUtcDate(endDate, timeZone);
  const windowStartUtc = new Date(
    todayStartUtc.getTime() - BASEBALL_WINDOW_START_BUFFER_HOURS * 60 * 60 * 1000
  );

  return {
    timeZone,
    startBufferHours: BASEBALL_WINDOW_START_BUFFER_HOURS,
    commenceTimeFrom: formatOddsApiIso(windowStartUtc),
    commenceTimeTo: formatOddsApiIso(windowEndUtc)
  };
}

function chunkArray(items, size) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function getCommenceTimeRange(games) {
  const times = games
    .map(game => game.commence_time)
    .filter(Boolean)
    .sort();
  return {
    earliest: times[0] || null,
    latest: times[times.length - 1] || null
  };
}

function summarizeGames(oddsData) {
  return oddsData.map(game => ({
    id: game.id,
    homeTeam: game.home_team,
    awayTeam: game.away_team,
    commenceTime: game.commence_time,
    bookmakers: game.bookmakers?.length || 0
  }));
}

function compareOddsGames(left, right) {
  const leftTime = String(left?.commence_time || '');
  const rightTime = String(right?.commence_time || '');
  if (leftTime < rightTime) return -1;
  if (leftTime > rightTime) return 1;

  const leftId = String(left?.id || '');
  const rightId = String(right?.id || '');
  if (leftId < rightId) return -1;
  if (leftId > rightId) return 1;
  return 0;
}

function mergeOddsGames(...feeds) {
  const gamesById = new Map();
  feeds.forEach(feed => {
    (Array.isArray(feed) ? feed : []).forEach(game => {
      if (game?.id) gamesById.set(game.id, game);
    });
  });
  return Array.from(gamesById.values()).sort(compareOddsGames);
}

function findBookmaker(bookmakers, key) {
  return (Array.isArray(bookmakers) ? bookmakers : [])
    .find(book => book?.key === key) || null;
}

function upsertBookmaker(bookmakers, book) {
  const next = Array.isArray(bookmakers) ? [...bookmakers] : [];
  const index = next.findIndex(existing => existing?.key === book.key);
  if (index >= 0) next[index] = book;
  else next.push(book);
  return next;
}

// Union a Polymarket book onto this run's US-region games by Odds API event id.
// Matching ids keep the US skeleton (commence_time, teams, sport_key, existing
// books) and only upsert bookmaker key "polymarket".
function mergePolymarketBookmakers(usGames, ...polymarketFeeds) {
  const polymarketById = new Map();
  polymarketFeeds.forEach(feed => {
    (Array.isArray(feed) ? feed : []).forEach(game => {
      if (!game?.id) return;
      const book = findBookmaker(game.bookmakers, POLYMARKET_BOOKMAKER_KEY);
      if (book) polymarketById.set(game.id, book);
    });
  });

  return (Array.isArray(usGames) ? usGames : []).map(game => {
    const existingBooks = Array.isArray(game?.bookmakers) ? game.bookmakers : [];
    const polymarketBook = game?.id ? polymarketById.get(game.id) : null;

    if (polymarketBook) {
      return {
        ...game,
        bookmakers: upsertBookmaker(existingBooks, polymarketBook)
      };
    }

    const withoutPolymarket = existingBooks.filter(
      book => book?.key !== POLYMARKET_BOOKMAKER_KEY
    );
    if (withoutPolymarket.length === existingBooks.length) return game;
    return { ...game, bookmakers: withoutPolymarket };
  });
}

function parseJsonField(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || value.trim() === '') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function requestedMarketSet(markets) {
  return new Set(
    String(markets || 'h2h')
      .split(',')
      .map(value => value.trim())
      .filter(Boolean)
  );
}

function parseTimestampMs(value) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function isoTimestamp(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return formatOddsApiIso(new Date());
  return formatOddsApiIso(date);
}

function normalizeName(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[.'’]/g, '')
    .replace(/[()]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function nameContainsPhrase(haystack, needle) {
  if (!needle || needle.length < 4) return false;
  return haystack === needle
    || haystack.startsWith(`${needle} `)
    || haystack.endsWith(` ${needle}`)
    || haystack.includes(` ${needle} `);
}

function gammaTeamLabels(team) {
  const name = String(team?.name || '').trim();
  const alias = String(team?.alias || '').trim();
  const abbreviation = String(team?.abbreviation || '').trim();
  const labels = [name, alias, abbreviation];
  if (alias && name && normalizeName(alias) !== normalizeName(name)) {
    labels.push(`${alias} ${name}`);
    const aliasWithoutParen = alias.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
    if (aliasWithoutParen && aliasWithoutParen !== alias) {
      labels.push(`${aliasWithoutParen} ${name}`);
    }
  }
  return labels.filter(Boolean);
}

function teamMatches(oddsName, gammaTeam) {
  const odds = normalizeName(oddsName);
  if (!odds) return false;
  return gammaTeamLabels(gammaTeam).some(label => {
    const normalized = normalizeName(label);
    if (!normalized) return false;
    if (odds === normalized) return true;
    if (normalized.split(' ').length >= 2 && odds.startsWith(`${normalized} `)) return true;
    if (odds.split(' ').length >= 2 && normalized.startsWith(`${odds} `)) return true;
    return nameContainsPhrase(odds, normalized) || nameContainsPhrase(normalized, odds);
  });
}

function pairGammaTeams(game, gammaTeams) {
  const teams = Array.isArray(gammaTeams) ? gammaTeams.filter(Boolean) : [];
  if (teams.length !== 2) return null;
  const homeMatches = teams.filter(team => teamMatches(game.home_team, team));
  const awayMatches = teams.filter(team => teamMatches(game.away_team, team));
  if (homeMatches.length !== 1 || awayMatches.length !== 1) return null;
  if (homeMatches[0] === awayMatches[0]) return null;
  return { home: homeMatches[0], away: awayMatches[0] };
}

function isPrimaryGammaGameEvent(event) {
  const slug = String(event?.slug || '');
  const teams = Array.isArray(event?.teams) ? event.teams : [];
  return GAMMA_PRIMARY_SLUG.test(slug) && teams.length === 2;
}

function probabilityToAmerican(probability) {
  const value = Number(probability);
  if (!(value > 0) || !(value < 1)) return null;
  const clamped = Math.min(0.999, Math.max(0.001, value));
  if (clamped >= 0.5) return Math.round((-clamped / (1 - clamped)) * 100);
  return Math.round(((1 - clamped) / clamped) * 100);
}

function yesNoProbability(market) {
  if (Number.isFinite(market?.bestBid) && Number.isFinite(market?.bestAsk)) {
    return (Number(market.bestBid) + Number(market.bestAsk)) / 2;
  }
  const outcomes = parseJsonField(market?.outcomes).map(value => String(value));
  const prices = parseJsonField(market?.outcomePrices).map(Number);
  const yesIndex = outcomes.findIndex(name => name.toLowerCase() === 'yes');
  const index = yesIndex >= 0 ? yesIndex : 0;
  return prices[index];
}

function yesNoToken(market) {
  const outcomes = parseJsonField(market?.outcomes).map(value => String(value));
  const tokens = parseJsonField(market?.clobTokenIds).map(value => String(value));
  const yesIndex = outcomes.findIndex(name => name.toLowerCase() === 'yes');
  const index = yesIndex >= 0 ? yesIndex : 0;
  return tokens[index] || null;
}

function isYesNoOutcomes(outcomes) {
  const names = outcomes.map(value => String(value).toLowerCase());
  return names.length === 2 && names.includes('yes') && names.includes('no');
}

function isDrawMarket(market) {
  const title = String(market?.groupItemTitle || '');
  const question = String(market?.question || '');
  return /\bdraw\b/i.test(title) || /\bdraw\b/i.test(question);
}

function mapOutcomeNameToUs(outcomeName, pairing, game) {
  const name = String(outcomeName || '');
  if (/^over$/i.test(name)) return 'Over';
  if (/^under$/i.test(name)) return 'Under';
  if (teamMatches(name, pairing.home) || normalizeName(name) === normalizeName(game.home_team)) {
    return game.home_team;
  }
  if (teamMatches(name, pairing.away) || normalizeName(name) === normalizeName(game.away_team)) {
    return game.away_team;
  }
  return null;
}

function buildPricedOutcome(name, probability, sid, point) {
  const price = probabilityToAmerican(probability);
  if (price == null || !name) return null;
  const outcome = { name, price };
  if (sid) outcome.sid = sid;
  if (point != null && Number.isFinite(Number(point))) outcome.point = Number(point);
  return outcome;
}

function twoWayOutcomes(market, pairing, game, { swapPoints = false } = {}) {
  const names = parseJsonField(market?.outcomes);
  const prices = parseJsonField(market?.outcomePrices).map(Number);
  const tokens = parseJsonField(market?.clobTokenIds).map(value => String(value));
  const line = Number(market?.line);
  const hasLine = Number.isFinite(line);
  const outcomes = [];
  for (let index = 0; index < names.length; index += 1) {
    const usName = mapOutcomeNameToUs(names[index], pairing, game);
    if (!usName) return null;
    let point;
    if (hasLine && swapPoints) {
      point = index === 0 ? line : -line;
    }
    const outcome = buildPricedOutcome(usName, prices[index], tokens[index], point);
    if (!outcome) continue;
    outcomes.push(outcome);
  }
  return outcomes;
}

function pickBalancedMarket(markets, type) {
  const candidates = (Array.isArray(markets) ? markets : [])
    .filter(market => market?.sportsMarketType === type && market?.closed !== true)
    .map(market => {
      const prices = parseJsonField(market.outcomePrices).map(Number);
      const probability = prices.find(value => Number.isFinite(value) && value > 0 && value < 1);
      return { market, probability };
    })
    .filter(item => Number.isFinite(item.probability));
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => (
    Math.abs(left.probability - 0.5) - Math.abs(right.probability - 0.5)
  ));
  return candidates[0].market;
}

function buildGammaH2hMarket(event, pairing, game, observedAt) {
  const markets = Array.isArray(event?.markets) ? event.markets : [];
  const moneylines = markets.filter(market => (
    market?.sportsMarketType === 'moneyline' && market?.closed !== true
  ));
  const yesNoMarkets = moneylines.filter(market => isYesNoOutcomes(parseJsonField(market.outcomes)));
  const twoWayMarkets = moneylines.filter(market => !isYesNoOutcomes(parseJsonField(market.outcomes)));

  if (yesNoMarkets.length >= 2) {
    const outcomes = [];
    yesNoMarkets.forEach(market => {
      if (isDrawMarket(market)) {
        const outcome = buildPricedOutcome('Draw', yesNoProbability(market), yesNoToken(market));
        if (outcome) outcomes.push(outcome);
        return;
      }
      const title = market.groupItemTitle || market.question || '';
      const usName = mapOutcomeNameToUs(title, pairing, game)
        || (teamMatches(title, pairing.home) ? game.home_team : null)
        || (teamMatches(title, pairing.away) ? game.away_team : null);
      const outcome = buildPricedOutcome(usName, yesNoProbability(market), yesNoToken(market));
      if (outcome) outcomes.push(outcome);
    });
    const unique = [];
    const seen = new Set();
    outcomes.forEach(outcome => {
      if (seen.has(outcome.name)) return;
      seen.add(outcome.name);
      unique.push(outcome);
    });
    if (unique.length < 2) return null;
    return { key: 'h2h', last_update: observedAt, outcomes: unique };
  }

  const twoWay = twoWayMarkets[0];
  if (!twoWay) return null;
  const outcomes = twoWayOutcomes(twoWay, pairing, game);
  if (!outcomes || outcomes.length < 2) return null;
  return { key: 'h2h', last_update: observedAt, outcomes };
}

function buildGammaSideMarket(event, pairing, game, type, observedAt) {
  const market = pickBalancedMarket(event?.markets, type);
  if (!market) return null;
  const outcomes = type === 'totals'
    ? twoWayOutcomes(market, pairing, game)
    : twoWayOutcomes(market, pairing, game, { swapPoints: true });
  if (!outcomes || outcomes.length < 2) return null;
  if (type === 'totals') {
    const line = Number(market.line);
    if (!Number.isFinite(line)) return null;
    if (!outcomes.every(outcome => outcome.name === 'Over' || outcome.name === 'Under')) {
      return null;
    }
    return {
      key: type,
      last_update: observedAt,
      outcomes: outcomes.map(outcome => ({ ...outcome, point: line }))
    };
  }
  if (!outcomes.every(outcome => Number.isFinite(outcome.point))) return null;
  return { key: type, last_update: observedAt, outcomes };
}

// Soccer totals and some alternate lines live on "<slug>-more-markets".
// Copy only the side markets this league asked for. A UCL request without
// spreads never picks up the handicap from that sibling. Half, corners,
// exact score, and to-advance events use other slugs and stay out.
function withSupplementalGammaMarkets(event, events, markets) {
  const wanted = requestedMarketSet(markets);
  const sibling = (Array.isArray(events) ? events : []).find(candidate => (
    candidate?.slug === `${event.slug}-more-markets`
    && parseTimestampMs(candidate.startTime) === parseTimestampMs(event.startTime)
  ));
  const extras = (Array.isArray(sibling?.markets) ? sibling.markets : []).filter(market => {
    const type = market?.sportsMarketType;
    return (type === 'totals' || type === 'spreads') && wanted.has(type);
  });
  if (extras.length === 0) return event;
  return { ...event, markets: [...(event.markets || []), ...extras] };
}

function gammaEventToPolymarketBook(event, game, markets, observedAt) {
  const pairing = pairGammaTeams(game, event?.teams);
  if (!pairing) return null;
  const wanted = requestedMarketSet(markets);
  const bookMarkets = [];
  if (wanted.has('h2h')) {
    const h2h = buildGammaH2hMarket(event, pairing, game, observedAt);
    if (h2h) bookMarkets.push(h2h);
  }
  if (wanted.has('spreads')) {
    const spreads = buildGammaSideMarket(event, pairing, game, 'spreads', observedAt);
    if (spreads) bookMarkets.push(spreads);
  }
  if (wanted.has('totals')) {
    const totals = buildGammaSideMarket(event, pairing, game, 'totals', observedAt);
    if (totals) bookMarkets.push(totals);
  }
  if (bookMarkets.length === 0) return null;
  const book = {
    key: POLYMARKET_BOOKMAKER_KEY,
    title: 'Polymarket',
    last_update: observedAt,
    markets: bookMarkets
  };
  if (event?.id != null) book.sid = String(event.id);
  return book;
}

function findMatchingGammaEvent(game, events) {
  const commenceMs = parseTimestampMs(game?.commence_time);
  if (commenceMs == null) return null;
  const matches = [];
  (Array.isArray(events) ? events : []).forEach(event => {
    if (!isPrimaryGammaGameEvent(event)) return;
    if (!pairGammaTeams(game, event.teams)) return;
    const startMs = parseTimestampMs(event.startTime);
    if (startMs == null) return;
    const delta = Math.abs(startMs - commenceMs);
    if (delta > GAMMA_MATCH_WINDOW_MS) return;
    matches.push({ event, delta });
  });
  if (matches.length === 0) return null;
  matches.sort((left, right) => left.delta - right.delta);
  if (matches.length > 1 && matches[1].delta === matches[0].delta) return null;
  return matches[0].event;
}

function mergeGammaPolymarketBookmakers(usGames, gammaEvents, markets, observedAt = new Date()) {
  // Keep the published quote clock at Git's second precision so an observation
  // in the commit's final fractional second remains compatible with its timestamp.
  const quoteObservedAt = isoTimestamp(observedAt);
  const primaryEvents = (Array.isArray(gammaEvents) ? gammaEvents : [])
    .filter(isPrimaryGammaGameEvent);
  const synthetic = (Array.isArray(usGames) ? usGames : [])
    .map(game => {
      try {
        const event = findMatchingGammaEvent(game, primaryEvents);
        if (!event) return null;
        const book = gammaEventToPolymarketBook(
          withSupplementalGammaMarkets(event, gammaEvents, markets),
          game,
          markets,
          quoteObservedAt
        );
        if (!book) return null;
        return { id: game.id, bookmakers: [book] };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return mergePolymarketBookmakers(usGames, synthetic);
}

function logPolymarketFailure(sport, error) {
  const status = Number.isInteger(error?.response?.status)
    ? error.response.status
    : null;
  const detail = status ? `${error.message} (HTTP ${status})` : String(error?.message || error);
  console.warn(
    `Polymarket odds unavailable for ${sport}; publishing US odds without it (${detail})`
  );
}

async function fetchGammaEvents(sportKey, request, commenceRange = {}) {
  const seriesId = GAMMA_SERIES_BY_SPORT_KEY[sportKey];
  if (!seriesId) return [];

  const events = [];
  for (let page = 0; page < GAMMA_EVENTS_MAX_PAGES; page += 1) {
    const params = {
      series_id: seriesId,
      closed: false,
      active: true,
      limit: GAMMA_EVENTS_PAGE_SIZE,
      offset: page * GAMMA_EVENTS_PAGE_SIZE
    };
    if (commenceRange.earliest) {
      const fromMs = parseTimestampMs(commenceRange.earliest);
      if (fromMs != null) {
        params.start_time_min = isoTimestamp(new Date(fromMs - GAMMA_MATCH_WINDOW_MS));
      }
    }
    if (commenceRange.latest) {
      const toMs = parseTimestampMs(commenceRange.latest);
      if (toMs != null) {
        params.start_time_max = isoTimestamp(new Date(toMs + GAMMA_MATCH_WINDOW_MS));
      }
    }
    const response = await request(`${GAMMA_API_BASE}/events`, params);
    const pageEvents = Array.isArray(response?.data) ? response.data : [];
    events.push(...pageEvents);
    if (pageEvents.length < GAMMA_EVENTS_PAGE_SIZE) break;
  }
  return events;
}

async function attachGammaPolymarket(sport, sportKey, usGames, markets, request, now) {
  const games = Array.isArray(usGames) ? usGames : [];
  if (games.length === 0 || !GAMMA_SERIES_BY_SPORT_KEY[sportKey]) {
    return { games, polymarketGameCount: 0 };
  }
  try {
    const gammaEvents = await fetchGammaEvents(sportKey, request, getCommenceTimeRange(games));
    // The Gamma prices have been collected by this time. Use one conservative
    // local observation timestamp for every synthetic book and market.
    const merged = mergeGammaPolymarketBookmakers(games, gammaEvents, markets, now());
    const polymarketGameCount = merged.filter(
      game => findBookmaker(game.bookmakers, POLYMARKET_BOOKMAKER_KEY)
    ).length;
    console.log(`Merged Polymarket into ${polymarketGameCount}/${merged.length} ${sport} games`);
    return { games: merged, polymarketGameCount };
  } catch (error) {
    logPolymarketFailure(sport, error);
    return { games, polymarketGameCount: 0 };
  }
}

function buildUsOddsParams({
  markets,
  regions = DEFAULT_REGIONS,
  eventIds,
  commenceTimeFrom,
  commenceTimeTo
}) {
  const params = {
    apiKey: ODDS_API_KEY,
    regions,
    markets,
    oddsFormat: 'american',
    dateFormat: 'iso'
  };
  if (eventIds != null) params.eventIds = eventIds;
  if (commenceTimeFrom != null) params.commenceTimeFrom = commenceTimeFrom;
  if (commenceTimeTo != null) params.commenceTimeTo = commenceTimeTo;
  return params;
}

function assertExpectedSportKey(oddsData, sportKey) {
  if (!Array.isArray(oddsData)) {
    throw new Error(`Unexpected ${sportKey} odds payload: expected an array`);
  }
  const games = oddsData;
  const unexpectedKeys = [...new Set(
    games
      .filter(game => game?.sport_key !== sportKey)
      .map(game => game?.sport_key || '(missing)')
  )];
  if (unexpectedKeys.length > 0) {
    throw new Error(
      `Refusing to write ${sportKey} odds: feed included foreign sport_key(s) ${unexpectedKeys.join(', ')}`
    );
  }
}

function countNflGamesByFeed(games) {
  const list = Array.isArray(games) ? games : [];
  return {
    regularSeasonGameCount: list.filter(
      game => game?.sport_key === NFL_REGULAR_SPORT_KEY
    ).length,
    preseasonGameCount: list.filter(
      game => game?.sport_key === NFL_PRESEASON_SPORT_KEY
    ).length
  };
}

function addOddsGamesById(target, oddsData) {
  (Array.isArray(oddsData) ? oddsData : []).forEach(game => {
    if (game?.id) target.set(game.id, game);
  });
}

function needsBaseballDirectFallback(events, eventOddsData) {
  const eventIds = new Set(
    (Array.isArray(events) ? events : [])
      .map(event => event?.id)
      .filter(Boolean)
  );
  if (eventIds.size === 0) return true;

  const oddsIds = new Set(
    (Array.isArray(eventOddsData) ? eventOddsData : [])
      .map(game => game?.id)
      .filter(Boolean)
  );
  return [...eventIds].some(id => !oddsIds.has(id));
}

function isGameWithinWindow(game, window) {
  const commenceTime = Date.parse(game?.commence_time);
  return Number.isFinite(commenceTime)
    && commenceTime >= new Date(window.commenceTimeFrom).getTime()
    && commenceTime < new Date(window.commenceTimeTo).getTime();
}

// Recurring UTC month-day window. end is exclusive, and the window may wrap
// the new year. { start: 31 Oct, end: 8 Apr } is active through 7 April.
function isSeasonWindowActive(window, now = new Date()) {
  const current = monthDayValue({
    month: now.getUTCMonth() + 1,
    day: now.getUTCDate()
  });
  const start = monthDayValue(window.start);
  const end = monthDayValue(window.end);
  if (start < end) return current >= start && current < end;
  return current >= start || current < end;
}

// Whether a sport is in season right now (UTC).
function isSportActive(sport, now = new Date()) {
  if (sport.window) {
    const t = now.getTime();
    return t >= new Date(sport.window.start).getTime() && t < new Date(sport.window.end).getTime();
  }
  if (sport.seasonWindow) return isSeasonWindowActive(sport.seasonWindow, now);
  if (sport.seasonMonths) {
    return sport.seasonMonths.includes(now.getUTCMonth() + 1);
  }
  return true;
}

function loadPreviousSummary() {
  const previous = JSON.parse(fs.readFileSync(path.join(ODDS_DIR, 'summary.json'), 'utf8'));
  if (!previous || !Array.isArray(previous.sports)) throw new Error('Invalid odds summary');
  readPublicationEntries(previous.publication);
  return previous;
}

// Last-fetch state from the previous run, keyed by the artifact file.
function lastFetchedFromSummary(previous) {
  const map = Object.fromEntries(previous.sports.filter(s => s.fileName).map(s => [s.fileName, {
    lastFetched: s.lastFetched || null,
    lastFetchStartedAt: s.lastFetchStartedAt || null,
    gameCount: s.gameCount,
    lastAttemptAt: s.lastAttemptAt || null,
    lastAttemptStatus: s.lastAttemptStatus || null,
    lastError: s.lastError || null,
    regularSeasonGameCount: s.regularSeasonGameCount,
    preseasonGameCount: s.preseasonGameCount
  }]));
  const nflState = map['nfl.json'];
  if (nflState && (!Number.isInteger(nflState.regularSeasonGameCount) || !Number.isInteger(nflState.preseasonGameCount))) {
    try {
      const existingNfl = JSON.parse(fs.readFileSync(path.join(ODDS_DIR, 'nfl.json'), 'utf8'));
      Object.assign(nflState, countNflGamesByFeed(existingNfl));
    } catch {
      nflState.regularSeasonGameCount ??= 0;
      nflState.preseasonGameCount ??= 0;
    }
  }
  return map;
}

function getLastFetchStartedAt(sportState) {
  // Old receipts used the run's start time as lastFetched. Continue using
  // it for scheduling until this league has a successful new-format fetch.
  return [sportState?.lastFetchStartedAt, sportState?.lastFetched].find(
    timestamp => typeof timestamp === 'string' && parseTimestampMs(timestamp) != null
  ) ?? null;
}

// Measure cadence from the run start of the last successful fetch. Half-step
// slack accommodates dispatch jitter without letting fetch duration delay runs.
function isSportDue(sport, lastFetchStartedAt, now = new Date()) {
  const startedAtMs = parseTimestampMs(lastFetchStartedAt);
  if (startedAtMs == null) return true;
  const every = sport.fetchEveryMinutes || RUN_EVERY_MIN;
  const elapsedMin = (now.getTime() - startedAtMs) / 60000;
  return elapsedMin >= every - RUN_EVERY_MIN / 2;
}

const MINUTE = 60_000;
const PREGAME_WINDOW = 120 * MINUTE;

// Only a digest-bound, recent occurrence may accelerate a whole league. We
// never narrow the full artifact to the games that triggered the refresh.
function hasPregameEvent(sport, state, entry, now, read) {
  const observed = parseTimestampMs(entry?.observedAtUtc);
  if (entry?.kind !== 'available' || observed == null || observed > now ||
      now - observed > 10 * MINUTE || state?.lastFetched !== entry.observedAtUtc) return false;
  const bytes = read(path.join(ODDS_DIR, sport.fileName + '.json'));
  if (artifactDigest(bytes) !== entry.artifactSha256) throw new Error('Unverified schedule artifact');
  const rows = JSON.parse(bytes);
  if (!Array.isArray(rows) || state.gameCount !== rows.length) throw new Error('Bad schedule count');
  const keys = new Set([sport.sportKey, sport.preseasonSportKey].filter(Boolean));
  const ids = new Set();
  for (const game of rows) {
    const stamp = typeof game?.commence_time === 'string' ? parseTimestampMs(game.commence_time) : null;
    const canonical = stamp == null ? null : new Date(stamp).toISOString();
    if (!keys.has(game?.sport_key) || typeof game.id !== 'string' || !game.id.trim() ||
        ids.has(game.id) || !canonical || (game.commence_time !== canonical &&
        game.commence_time !== canonical.replace('.000Z', 'Z'))) {
      console.warn('Skipping pregame acceleration for invalid schedule identity:', sport.fileName);
      return false;
    }
    ids.add(game.id);
  }
  return [...keys].some(key => filterRetractedSourceEvents(key, rows.filter(g => g.sport_key === key))
    .some(game => {
      const ms = Date.parse(game.commence_time) - now;
      return ms > 0 && ms <= PREGAME_WINDOW;
    }));
}

function planDispatch(inSeason, previous, stateByFile, now, force = false, read = fs.readFileSync) {
  const regular = [], accelerated = [];
  const at = now.getTime();
  const entries = readPublicationEntries(previous.publication);
  for (const sport of inSeason) {
    if (!isSportActive(sport, now)) continue;
    const file = sport.fileName + '.json';
    const state = stateByFile[file];
    const start = getLastFetchStartedAt(state);
    // A failed attempt has no successful start of its own. Its attempt time
    // suppresses duplicate dispatches without refreshing lastFetched.
    const last = Math.max(parseTimestampMs(start) ?? -Infinity,
      state?.lastAttemptStatus === 'failed' ? parseTimestampMs(state.lastAttemptAt) ?? -Infinity : -Infinity);
    if (Math.floor(last / MINUTE) >= Math.floor(at / MINUTE)) continue;
    const interval = sport.fetchEveryMinutes * MINUTE;
    if (force || (Math.floor(last / interval) < Math.floor(at / interval) &&
        isSportDue(sport, Number.isFinite(last) ? new Date(last).toISOString() : null, now))) {
      regular.push(sport);
      continue;
    }
    if (hasPregameEvent(sport, state, entries[file], at, read)) accelerated.push(sport);
  }
  // Preserve priority for baseline discovery when the provider reports low credits.
  return regular.concat(accelerated);
}

// Ensure odds directory exists
if (!fs.existsSync(ODDS_DIR)) {
  fs.mkdirSync(ODDS_DIR, { recursive: true });
}

function buildApiRequestUrl(url, params = {}) {
  const requestUrl = new URL(url);
  Object.entries(params).forEach(([name, value]) => {
    if (value !== undefined && value !== null) {
      requestUrl.searchParams.set(name, String(value));
    }
  });
  return requestUrl;
}

async function fetchJson(url, params, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs || ODDS_API_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(buildApiRequestUrl(url, params), {
      headers: {
        accept: 'application/json',
        'user-agent': 'odds-fetcher'
      },
      redirect: 'error',
      signal: controller.signal
    });
    const headers = Object.fromEntries(response.headers.entries());
    options.onHeaders?.(headers);
    const rawBody = await response.text();
    let data = null;
    if (rawBody) {
      try {
        data = JSON.parse(rawBody);
      } catch {
        data = rawBody;
      }
    }
    if (!response.ok) {
      const error = new Error(`Request failed with status code ${response.status}`);
      error.response = { status: response.status, data, headers };
      throw error;
    }

    return { data, headers, status: response.status };
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutError = new Error(`Request timed out after ${timeoutMs}ms`);
      timeoutError.code = 'ETIMEDOUT';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// Retry logic for API calls
async function fetchWithRetry(url, params, maxRetries = 3, delay = 1000, options = {}) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    // Reserve synchronously before every send, including a failed prior
    // transmission. Refusal is terminal and never enters the retry loop.
    options.beforeAttempt?.(url, params);
    try {
      console.log(`API attempt ${attempt}/${maxRetries}...`);
      return await fetchJson(url, params, options);
    } catch (error) {
      console.error(`Attempt ${attempt} failed:`, error.message);
      
      if (error.response?.status === 429) {
        // Rate limit - wait longer
        const waitTime = delay * Math.pow(2, attempt - 1);
        console.log(`Rate limited. Waiting ${waitTime}ms before retry...`);
        await new Promise(resolve => setTimeout(resolve, waitTime));
      } else if (attempt === maxRetries) {
        throw error;
      } else {
        // Other errors - wait and retry
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }
}

async function fetchProviderStatus(request = fetchWithRetry) {
  try {
    const response = await request(ODDS_API_SPORTS_URL, {
      apiKey: ODDS_API_KEY
    }, 2);
    const quota = parseQuotaHeaders(response.headers);
    if (quota) {
      console.log(`Quota check: ${quota.remaining ?? 'unknown'} credits remaining, ${quota.used ?? 'unknown'} used`);
    }
    return {
      quota,
      availableSportKeys: parseAvailableSportKeys(response.data)
    };
  } catch (error) {
    console.warn(`Quota check failed (${error.message}); paid requests disabled.`);
    return { quota: null, availableSportKeys: null };
  }
}

async function refreshQuotaAfterCollection(lastObservedQuota) {
  // A serial, no-credit /sports read gives account totals after concurrent
  // requests have settled, even if their response headers arrived out of order.
  try {
    const response = await fetchJson(ODDS_API_SPORTS_URL, { apiKey: ODDS_API_KEY }, {
      timeoutMs: Math.min(ODDS_API_TIMEOUT_MS, 3000)
    });
    const quota = parseQuotaHeaders(response.headers);
    if (quota && (quota.remaining !== null || quota.used !== null)) {
      return { ...quota, last: lastObservedQuota?.last ?? null };
    }
    console.warn('Post-collection quota check returned no account totals; using observed collection headers.');
  } catch (error) {
    console.warn(`Post-collection quota check failed (${error.message}); using observed collection headers.`);
  }
  return lastObservedQuota;
}

function selectSportsWithinQuota(sports, quota) {
  let spendable = Number.isSafeInteger(quota?.remaining)
    ? quota.remaining - QUOTA_RESERVE_CREDITS : 0;
  const selected = [];
  const skipped = [];

  sports.forEach(sport => {
    const estimatedCredits = estimateCredits(sport);
    if (spendable >= estimatedCredits) {
      selected.push(sport);
      spendable -= estimatedCredits;
    } else {
      skipped.push({ sport, estimatedCredits });
    }
  });

  return { selected, skipped };
}

// A dispatched request can be billed even when its response is lost.
// Never refill from concurrent headers or borrow another league's allocation.
function requestBudget(selected, quota) {
  const held = new Map(selected.map(s => [s.fileName, estimateCredits(s)]));
  let spare = (Number.isSafeInteger(quota?.remaining) ? quota.remaining : 0) -
    QUOTA_RESERVE_CREDITS - selected.reduce((n, s) => n + estimateCredits(s), 0);
  if (selected.length && (spare < 0 || held.size !== selected.length)) throw new Error('Invalid reservation');
  return (sport, url, params) => {
    const allocation = held.get(sport.fileName);
    if (allocation == null) throw new Error('Unreserved sport');
    if (url === GAMMA_API_BASE + '/events' ||
        (BASEBALL_EVENT_WINDOW_SPORTS[sport.sportKey] &&
         url === ODDS_API_SPORTS_URL + sport.sportKey + '/events')) return;
    const keys = [];
    if (sport.includeRegularSeason !== false) keys.push(sport.sportKey);
    if (sport.includePreseason && sport.preseasonSportKey) keys.push(sport.preseasonSportKey);
    if (!keys.some(key => url === ODDS_API_SPORTS_URL + key + '/odds/')) {
      throw new Error('Unrecognized provider target');
    }
    const cost = countCsvValues(params.markets) * countCsvValues(params.regions);
    if (!cost || params.regions !== sport.regions || params.markets !== sport.markets ||
        cost > allocation + spare) throw new Error('Provider reserve prevents another paid request');
    spare -= Math.max(0, cost - allocation);
    held.set(sport.fileName, Math.max(0, allocation - cost));
  };
}

async function fetchBaseballOddsByEventWindow(config, windowConfig, dependencies = {}) {
  const request = dependencies.fetchRequest || fetchWithRetry;
  const writeFile = dependencies.writeFile || writeFileAtomically;
  const now = dependencies.now || (() => new Date());
  const {
    sport,
    sportKey,
    fileName,
    markets = 'h2h,spreads,totals',
    regions = DEFAULT_REGIONS
  } = config;
  const { timeZone, debugPrefix, slateLabel } = windowConfig;
  const window = buildBaseballEventWindow(timeZone);
  console.log(
    `Fetching ${sport} events from ${window.commenceTimeFrom} to ${window.commenceTimeTo} (${window.timeZone})...`
  );

  const eventsResponse = await request(`https://api.the-odds-api.com/v4/sports/${sportKey}/events`, {
    apiKey: ODDS_API_KEY,
    dateFormat: 'iso',
    commenceTimeFrom: window.commenceTimeFrom,
    commenceTimeTo: window.commenceTimeTo
  });
  assertExpectedSportKey(eventsResponse.data, sportKey);
  const events = eventsResponse.data;
  const eventIds = [...new Set(events.map(event => event.id).filter(Boolean))];
  console.log(`Fetched ${events.length} ${sport} events in ${slateLabel}`);

  const eventOddsById = new Map();
  let latestQuota = parseQuotaHeaders(eventsResponse.headers);
  const batches = chunkArray(eventIds, BASEBALL_EVENT_ID_BATCH_SIZE);
  const oddsUrl = `https://api.the-odds-api.com/v4/sports/${sportKey}/odds/`;

  for (const batch of batches) {
    console.log(`Fetching ${sport} odds for ${batch.length} event ids...`);
    const usParams = buildUsOddsParams({
      markets,
      regions,
      eventIds: batch.join(',')
    });
    const response = await request(oddsUrl, usParams);
    latestQuota = parseQuotaHeaders(response.headers) || latestQuota;
    assertExpectedSportKey(response.data, sportKey);
    addOddsGamesById(eventOddsById, response.data);
  }

  const eventOddsData = eventIds
    .map(id => eventOddsById.get(id))
    .filter(Boolean);

  const directOddsById = new Map();
  const directFallbackUsed = needsBaseballDirectFallback(events, eventOddsData);
  const fallbackUsParams = buildUsOddsParams({
    markets,
    regions,
    commenceTimeFrom: window.commenceTimeFrom,
    commenceTimeTo: window.commenceTimeTo
  });
  if (directFallbackUsed) {
    console.log(`Fetching ${sport} direct odds fallback for ${slateLabel}...`);
    const directResponse = await request(oddsUrl, fallbackUsParams);
    latestQuota = parseQuotaHeaders(directResponse.headers) || latestQuota;
    assertExpectedSportKey(directResponse.data, sportKey);
    addOddsGamesById(directOddsById, directResponse.data);
  } else {
    console.log(`Skipping ${sport} direct odds fallback; event-ID odds were complete.`);
  }

  const mergedOddsById = new Map();
  addOddsGamesById(mergedOddsById, eventOddsData);
  addOddsGamesById(mergedOddsById, Array.from(directOddsById.values()));

  let oddsData = Array.from(mergedOddsById.values())
    .filter(game => isGameWithinWindow(game, window));
  const missingOddsEventIds = eventIds.filter(id => !mergedOddsById.has(id));
  const warning = events.length > 0 && missingOddsEventIds.length > 0
    ? `${missingOddsEventIds.length} ${sport} event(s) returned by /events had no odds after event-id and direct /odds fetches`
    : null;
  const commenceRange = getCommenceTimeRange(oddsData);
  const gammaMerge = await attachGammaPolymarket(
    sport,
    sportKey,
    oddsData,
    markets,
    request,
    now
  );
  oddsData = gammaMerge.games;
  const polymarketGameCount = gammaMerge.polymarketGameCount;

  if (warning) {
    console.warn(`Warning: ${warning}`);
  }

  const filePath = path.join(ODDS_DIR, `${fileName}.json`);
  writeFile(filePath, serializeCoreOdds(oddsData));
  const completedAt = now().toISOString();

  console.log(`Fetched odds for ${oddsData.length} ${sport} events`);
  console.log(`${sport} odds saved to ${filePath}`);

  const usPaidRequests = batches.length + (directFallbackUsed ? 1 : 0);
  return {
    sport,
    completedAt,
    gameCount: oddsData.length,
    estimatedCredits: countCsvValues(markets) * countCsvValues(regions) * usPaidRequests,
    quota: latestQuota,
    debug: {
      [`${debugPrefix}WindowStart`]: window.commenceTimeFrom,
      [`${debugPrefix}WindowEnd`]: window.commenceTimeTo,
      [`${debugPrefix}WindowTimeZone`]: window.timeZone,
      [`${debugPrefix}EventCount`]: events.length,
      [`${debugPrefix}EventOddsCount`]: eventOddsData.length,
      [`${debugPrefix}DirectFallbackUsed`]: directFallbackUsed,
      [`${debugPrefix}DirectOddsCount`]: directOddsById.size,
      [`${debugPrefix}MergedOddsCount`]: oddsData.length,
      [`${debugPrefix}PolymarketGameCount`]: polymarketGameCount,
      earliestCommenceTime: commenceRange.earliest,
      latestCommenceTime: commenceRange.latest,
      warning,
      missingOddsEventIds
    },
    games: summarizeGames(oddsData)
  };
}

async function fetchSeasonOdds(config, dependencies = {}) {
  const request = dependencies.fetchRequest || fetchWithRetry;
  const writeFile = dependencies.writeFile || writeFileAtomically;
  const now = dependencies.now || (() => new Date());
  const {
    sport,
    sportKey,
    preseasonSportKey,
    fileName,
    markets = 'h2h,spreads,totals',
    regions = DEFAULT_REGIONS,
    includePreseason = false,
    includeRegularSeason = true
  } = config;
  const requestParams = buildUsOddsParams({ markets, regions });
  const regularUrl = `https://api.the-odds-api.com/v4/sports/${sportKey}/odds/`;
  const preseasonUrl = `https://api.the-odds-api.com/v4/sports/${preseasonSportKey}/odds/`;
  let latestQuota = null;
  const fetchSeasonFeed = async url => {
    const response = await request(url, requestParams);
    latestQuota = parseQuotaHeaders(response?.headers) || latestQuota;
    return response;
  };

  console.log(`Fetching ${sport} ${includeRegularSeason ? 'regular-season' : 'preseason-only'} odds...`);
  const regularPromise = includeRegularSeason
    ? fetchSeasonFeed(regularUrl)
    : Promise.resolve(null);
  const preseasonPromise = includePreseason
    ? fetchSeasonFeed(preseasonUrl)
    : Promise.resolve(null);

  // Wait for both required feeds to settle, even if one fails. Both can
  // consume quota, and the league file is written only if both succeed.
  const feedResults = await Promise.allSettled([
    regularPromise,
    preseasonPromise
  ]);
  const failedFeed = feedResults.find(result => result.status === 'rejected');
  if (failedFeed) throw failedFeed.reason;
  const [regularResponse, preseasonResponse] = feedResults.map(result => result.value);
  if (includeRegularSeason) assertExpectedSportKey(regularResponse?.data, sportKey);
  if (includePreseason) assertExpectedSportKey(preseasonResponse?.data, preseasonSportKey);
  const regularSeasonOdds = includeRegularSeason ? regularResponse.data : [];
  const preseasonOdds = includePreseason ? preseasonResponse.data : [];
  let oddsData = mergeOddsGames(regularSeasonOdds, preseasonOdds);
  const gammaMerge = await attachGammaPolymarket(
    sport,
    sportKey,
    oddsData,
    markets,
    request,
    now
  );
  oddsData = gammaMerge.games;

  const filePath = path.join(ODDS_DIR, `${fileName}.json`);
  writeFile(filePath, serializeCoreOdds(oddsData));
  const completedAt = now().toISOString();
  console.log(
    `Fetched ${regularSeasonOdds.length} regular-season and ${preseasonOdds.length} preseason ${sport} games with odds`
  );
  console.log(`${sport} odds saved to ${filePath}`);

  return {
    sport,
    completedAt,
    gameCount: oddsData.length,
    regularSeasonGameCount: regularSeasonOdds.length,
    preseasonGameCount: preseasonOdds.length,
    estimatedCredits: estimateCredits(config),
    quota: latestQuota,
    games: summarizeGames(oddsData)
  };
}

async function fetchOdds(config, dependencies = {}) {
  const request = dependencies.fetchRequest || fetchWithRetry;
  const writeFile = dependencies.writeFile || writeFileAtomically;
  const now = dependencies.now || (() => new Date());
  const {
    sport,
    sportKey,
    fileName,
    markets = 'h2h,spreads,totals',
    regions = DEFAULT_REGIONS
  } = config;

  try {
    if (config.preseasonSportKey) {
      return await fetchSeasonOdds(config, { fetchRequest: request, writeFile, now });
    }

    const baseballWindowConfig = BASEBALL_EVENT_WINDOW_SPORTS[sportKey];
    if (baseballWindowConfig) {
      return await fetchBaseballOddsByEventWindow(config, baseballWindowConfig, {
        fetchRequest: request,
        writeFile,
        now
      });
    }

    console.log(`Fetching ${sport} odds (${estimateCredits(config)} estimated credits)...`);
    const oddsUrl = `https://api.the-odds-api.com/v4/sports/${sportKey}/odds/`;
    const usParams = buildUsOddsParams({ markets, regions });
    const response = await request(oddsUrl, usParams);

    let oddsData = Array.isArray(response.data) ? response.data : null;
    if (!oddsData) {
      throw new Error(`Unexpected ${sport} odds payload`);
    }
    assertExpectedSportKey(oddsData, sportKey);
    oddsData = filterRetractedSourceEvents(sportKey, oddsData);
    console.log(`Fetched ${oddsData.length} ${sport} games with odds`);

    let latestQuota = parseQuotaHeaders(response.headers);
    const gammaMerge = await attachGammaPolymarket(
      sport,
      sportKey,
      oddsData,
      markets,
      request,
      now
    );
    oddsData = gammaMerge.games;

    const filePath = path.join(ODDS_DIR, `${fileName}.json`);
    writeFile(filePath, serializeCoreOdds(oddsData));
    const completedAt = now().toISOString();

    console.log(`${sport} odds saved to ${filePath}`);

    return {
      sport,
      completedAt,
      gameCount: oddsData.length,
      estimatedCredits: estimateCredits(config),
      quota: latestQuota,
      games: summarizeGames(oddsData)
    };

  } catch (error) {
    console.error(`Error fetching ${sport} odds:`, error.message);
    if (error.response) {
      console.error('Response status:', error.response.status);
    }
    return {
      sport,
      error: {
        status: Number.isInteger(error.response?.status) ? error.response.status : null,
        message: String(error.message || 'Unknown provider failure').slice(0, 500)
      }
    };
  }
}

function buildSummarySport(sportConfig, attempt, previous, runStartedAt) {
  const successful = Boolean(attempt && !attempt.error);
  const failed = Boolean(attempt?.error);
  const summarySport = {
    sport: sportConfig.sport,
    gameCount: successful ? attempt.gameCount : (previous ? previous.gameCount : 0),
    fileName: `${sportConfig.fileName}.json`,
    lastFetched: successful ? attempt.completedAt : (previous?.lastFetched ?? null),
    lastFetchStartedAt: successful ? runStartedAt : (previous?.lastFetchStartedAt ?? null)
  };

  if (successful) {
    summarySport.lastAttemptAt = attempt.completedAt;
    summarySport.lastAttemptStatus = 'success';
    summarySport.lastError = null;
  } else if (failed) {
    summarySport.lastAttemptAt = runStartedAt;
    summarySport.lastAttemptStatus = 'failed';
    summarySport.lastError = attempt.error;
  } else if (previous?.lastAttemptAt || previous?.lastAttemptStatus || previous?.lastError) {
    summarySport.lastAttemptAt = previous.lastAttemptAt || null;
    summarySport.lastAttemptStatus = previous.lastAttemptStatus || null;
    summarySport.lastError = previous.lastError || null;
  }

  if (successful && attempt.debug) summarySport.debug = attempt.debug;
  if (sportConfig.preseasonSportKey) {
    summarySport.regularSeasonGameCount = successful
      ? attempt.regularSeasonGameCount
      : (previous?.regularSeasonGameCount ?? 0);
    summarySport.preseasonGameCount = successful
      ? attempt.preseasonGameCount
      : (previous?.preseasonGameCount ?? 0);
  }
  return summarySport;
}

function writeOmissionTransitions(previous, inSeason, publicationContext) {
  const publication = buildPublication(previous.publication, {
    ...publicationContext, attempts: new Map(), digests: new Map()
  });
  const previousEntries = readPublicationEntries(previous.publication);
  const previousSports = new Set(previous.sports.map(sport => sport.fileName));
  const reactivated = inSeason.filter(sport => {
    const file = `${sport.fileName}.json`;
    return previousEntries[file]?.kind === 'omitted' && !previousSports.has(file);
  });
  const omitted = Object.entries(publication.leagues)
    .some(([file, entry]) => entry.kind === 'omitted' && entry.generation !== previousEntries[file]?.generation);
  if (!omitted && reactivated.length === 0) return false;

  const sports = previous.sports.filter(sport => publicationContext.activeFiles.has(sport.fileName));
  for (const sport of reactivated) {
    sports.push(buildSummarySport(sport, null, null, publicationContext.observedAtUtc));
  }
  const summary = { ...previous, lastUpdated: publicationContext.observedAtUtc, sports, publication };
  writeFileAtomically(path.join(ODDS_DIR, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log('Prepared season coverage changes without a paid odds request.');
  return true;
}

async function fetchAllOdds() {
  try {
    console.log('Starting odds fetching...');

    const sourceParent = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { encoding: 'utf8' }).trim();
    const pinnedParent = process.env.ODDS_PUBLICATION_PARENT;
    if ((process.env.GITHUB_ACTIONS === 'true' || pinnedParent) && pinnedParent !== sourceParent) {
      throw new Error('GitHub Actions must capture the exact odds publication parent before fetching');
    }

    const now = new Date();
    // Manual dispatch cannot repeat an attempted UTC minute or bypass quota.
    const isForced = process.env.FORCE_FETCH === 'true';
    const previous = loadPreviousSummary();
    const lastFetched = lastFetchedFromSummary(previous);
    const inSeason = SPORTS.filter(s => isSportActive(s, now));
    const runStartedAt = now.toISOString();
    const publicationContext = {
      configuredFiles: SPORTS.map(s => `${s.fileName}.json`),
      activeFiles: new Set(inSeason.map(s => `${s.fileName}.json`)),
      sourceParent
    };
    const due = planDispatch(inSeason, previous, lastFetched, now, isForced);
    if (due.length === 0) {
      writeOmissionTransitions(previous, inSeason, {
        ...publicationContext, observedAtUtc: new Date().toISOString()
      });
      console.log(inSeason.length === 0
        ? 'No sports in season. No API quota used.'
        : 'In-season sports are not due yet. No API quota used.');
      return;
    }
    if (!ODDS_API_KEY) {
      throw new Error('ODDS_API_KEY is required');
    }
    console.log(`Fetching this run${isForced ? ' (forced)' : ''}: ${due.map(s => s.sport).join(', ')}`);

    let lastObservedQuota = null;
    const requestWithQuota = (url, params, maxRetries, delay, beforeAttempt) => fetchWithRetry(url, params, maxRetries, delay, {
      beforeAttempt,
      onHeaders: headers => {
        if (url.startsWith(ODDS_API_SPORTS_URL)) {
          lastObservedQuota = parseQuotaHeaders(headers) || lastObservedQuota;
        }
      }
    });
    const providerStatus = await fetchProviderStatus(requestWithQuota);
    const dueWithAvailability = due.map(sport => {
      if (!sport.preseasonSportKey) return sport;
      const planned = resolveSeasonFeeds(sport, providerStatus.availableSportKeys, now);
      console.log(
        `${sport.sport} preseason feed ${planned.includePreseason ? 'is available; including it' : 'is not active; skipping it'} this run.`
      );
      return planned;
    });
    const quotaBefore = providerStatus.quota;
    const { selected: quotaAllowed, skipped: quotaSkipped } = selectSportsWithinQuota(
      dueWithAvailability,
      quotaBefore
    );
    quotaSkipped.forEach(({ sport, estimatedCredits }) => {
      console.log(
        `Skipping ${sport.sport}: needs ${estimatedCredits} credits and reserve is ${QUOTA_RESERVE_CREDITS}`
      );
    });

    if (quotaAllowed.length === 0) {
      console.log('No due sports fit within the remaining quota reserve. No paid API quota used.');
    }
    
    const digests = new Map();
    const writeArtifact = (filePath, contents) => {
      writeFileAtomically(filePath, contents);
      digests.set(path.basename(filePath), artifactDigest(contents));
    };
    const charge = requestBudget(quotaAllowed, quotaBefore);
    const results = await Promise.all(quotaAllowed.map(s => fetchOdds(s, {
      fetchRequest: (url, params, retries, delay) =>
        requestWithQuota(url, params, retries, delay, (target, query) => charge(s, target, query)),
      writeFile: writeArtifact
    })));
    
    // Map every selected league's attempt, including failures. A green workflow is
    // not proof that every league refreshed; summary.json is the per-league receipt.
    const attemptedByFile = {};
    quotaAllowed.forEach((s, i) => {
      if (results[i]) attemptedByFile[`${s.fileName}.json`] = results[i];
    });
    const latestQuota = quotaAllowed.length > 0
      ? await refreshQuotaAfterCollection(lastObservedQuota)
      : lastObservedQuota;
    const failedAttempts = results.filter(result => result?.error);
    
    // Build summary for all in-season sports, carrying forward last-fetch state
    // for any in-season sport not (successfully) fetched on this run.
    const summary = {
      lastUpdated: new Date().toISOString(),
      quota: latestQuota ? {
        remaining: latestQuota.remaining,
        used: latestQuota.used,
        lastRequestCost: latestQuota.last,
        reserveCredits: QUOTA_RESERVE_CREDITS
      } : null,
      status: failedAttempts.length > 0 || quotaSkipped.length > 0
        ? 'degraded'
        : 'healthy',
      sports: []
    };
    inSeason.forEach(s => {
      const fileKey = `${s.fileName}.json`;
      summary.sports.push(buildSummarySport(
        s,
        attemptedByFile[fileKey],
        lastFetched[fileKey],
        runStartedAt
      ));
    });
    summary.publication = buildPublication(previous.publication, {
      ...publicationContext,
      observedAtUtc: summary.lastUpdated,
      attempts: new Map(Object.entries(attemptedByFile)),
      digests
    });
    
    // Save combined summary
    const summaryPath = path.join(ODDS_DIR, 'summary.json');
    writeFileAtomically(summaryPath, JSON.stringify(summary, null, 2));
    
    console.log(`Summary saved to ${summaryPath}`);
    if (failedAttempts.length > 0) {
      console.warn(
        `Odds fetching completed with ${failedAttempts.length} failed league attempt(s): ${failedAttempts.map(result => result.sport).join(', ')}`
      );
    } else if (quotaSkipped.length > 0) {
      console.warn(`Odds fetching completed with ${quotaSkipped.length} quota-skipped league(s).`);
    } else {
      console.log('Enhanced odds fetching completed successfully!');
    }
    
  } catch (error) {
    console.error('Error in fetchAllOdds:', error.message);
    process.exit(1);
  }
}

if (require.main === module) {
  fetchAllOdds();
}

module.exports = {
  DEFAULT_REGIONS,
  GAMMA_SERIES_BY_SPORT_KEY,
  POLYMARKET_BOOKMAKER_KEY,
  SPORTS,
  assertExpectedSportKey,
  buildApiRequestUrl,
  buildSummarySport,
  buildUsOddsParams,
  countNflGamesByFeed,
  estimateCredits,
  fetchJson,
  fetchNflOdds: fetchSeasonOdds,
  fetchSeasonOdds,
  filterRetractedSourceEvents,
  loadSourceEventRetractions,
  serializeCoreOdds,
  writeFileAtomically,
  fetchOdds,
  getLastFetchStartedAt,
  isPrimaryGammaGameEvent,
  isSportActive,
  isSportDue,
  isPreseasonActive,
  resolveSeasonFeeds,
  mergeGammaPolymarketBookmakers,
  mergeOddsGames,
  mergePolymarketBookmakers,
  needsBaseballDirectFallback,
  parseAvailableSportKeys,
  probabilityToAmerican,
  RUN_EVERY_MIN,
  planDispatch,
  requestBudget,
  fetchWithRetry,
  selectSportsWithinQuota,
  teamMatches
};
