const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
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
  fetchNflOdds,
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
  selectSportsWithinQuota,
  teamMatches
} = require('./fetch-odds');
const { artifactDigest } = require('./publication-order');

const sport = { sport: 'WNBA', fileName: 'wnba' };
const previous = {
  gameCount: 4,
  lastFetched: '2026-08-02T15:45:00.000Z',
  lastAttemptAt: '2026-08-02T15:45:00.000Z',
  lastAttemptStatus: 'success',
  lastError: null
};
const nowIso = '2026-08-02T16:00:00.000Z';
const completedAt = '2026-08-02T16:00:08.123Z';

const success = buildSummarySport(sport, {
  sport: 'WNBA',
  gameCount: 7,
  completedAt,
  debug: { warning: null }
}, previous, nowIso);
assert.equal(success.lastFetched, completedAt);
assert.equal(success.lastFetchStartedAt, nowIso);
assert.equal(success.lastAttemptAt, completedAt);
assert.notEqual(success.lastAttemptAt, success.lastFetchStartedAt);
assert.equal(success.lastAttemptStatus, 'success');
assert.equal(success.lastError, null);
assert.equal(success.gameCount, 7);
assert.deepEqual(success.debug, { warning: null });

const failure = buildSummarySport(sport, {
  sport: 'WNBA',
  error: { status: 503, message: 'Request failed with status code 503' }
}, previous, nowIso);
assert.equal(failure.lastFetched, previous.lastFetched);
assert.equal(failure.lastFetchStartedAt, null);
assert.equal(failure.lastAttemptAt, nowIso);
assert.equal(failure.lastAttemptStatus, 'failed');
assert.deepEqual(failure.lastError, {
  status: 503,
  message: 'Request failed with status code 503'
});
assert.equal(failure.gameCount, previous.gameCount);
assert.equal(failure.debug, undefined);

const notDue = buildSummarySport(sport, undefined, previous, nowIso);
assert.equal(notDue.lastFetched, previous.lastFetched);
assert.equal(notDue.lastFetchStartedAt, null);
assert.equal(notDue.lastAttemptAt, previous.lastAttemptAt);
assert.equal(notDue.lastAttemptStatus, previous.lastAttemptStatus);
assert.equal(notDue.lastError, null);

const retainedLegacySuccess = buildSummarySport(sport, undefined, { ...success, lastAttemptAt: nowIso }, nowIso);
assert.equal(retainedLegacySuccess.lastFetched, completedAt);
assert.equal(retainedLegacySuccess.lastFetchStartedAt, nowIso);
assert.equal(retainedLegacySuccess.lastAttemptAt, nowIso, 'A skipped league cannot rewrite previously recorded attempt evidence.');

const successfulEmpty = buildSummarySport(sport, { sport: 'WNBA', gameCount: 0, completedAt }, previous, nowIso);
assert.equal(successfulEmpty.gameCount, 0);
assert.equal(successfulEmpty.lastAttemptAt, successfulEmpty.lastFetched);
assert.equal(successfulEmpty.lastFetched, completedAt);
assert.equal(successfulEmpty.lastFetchStartedAt, nowIso);

const firstFailure = buildSummarySport(sport, {
  sport: 'WNBA',
  error: { status: null, message: 'network unavailable' }
}, undefined, nowIso);
assert.equal(firstFailure.gameCount, 0);
assert.equal(firstFailure.lastFetched, null);
assert.equal(firstFailure.lastFetchStartedAt, null);
assert.equal(firstFailure.lastAttemptStatus, 'failed');

const laterAttempt = '2026-08-02T16:02:00.000Z';
const forcedFailure = buildSummarySport(sport, {
  error: { status: 503, message: 'provider unavailable' }
}, success, laterAttempt);
assert.equal(forcedFailure.lastFetched, completedAt);
assert.equal(forcedFailure.lastFetchStartedAt, nowIso);
assert.equal(forcedFailure.lastAttemptAt, laterAttempt);
const skippedAfterFailure = buildSummarySport(sport, undefined, forcedFailure, laterAttempt);
assert.equal(skippedAfterFailure.lastFetched, completedAt);
assert.equal(skippedAfterFailure.lastFetchStartedAt, nowIso);
assert.equal(skippedAfterFailure.lastAttemptAt, laterAttempt);
assert.equal(skippedAfterFailure.lastAttemptStatus, 'failed');

assert.equal(RUN_EVERY_MIN, 5);
assert.equal(DEFAULT_REGIONS, 'us');
assert.equal(POLYMARKET_BOOKMAKER_KEY, 'polymarket');
assert.equal(GAMMA_SERIES_BY_SPORT_KEY.soccer_epl, '10188');
assert.equal(GAMMA_SERIES_BY_SPORT_KEY.americanfootball_ncaaf, '12756');
assert.equal(GAMMA_SERIES_BY_SPORT_KEY.baseball_kbo, '10370');
assert.equal(GAMMA_SERIES_BY_SPORT_KEY.americanfootball_nfl, '12185');
assert.equal(probabilityToAmerican(0.5), -100);
assert.equal(probabilityToAmerican(0.355), 182);
assert.equal(probabilityToAmerican(0), null);
SPORTS.forEach(candidate => {
  assert.equal(candidate.regions, 'us', `${candidate.sport} must keep regions=us`);
});
const epl = SPORTS.find(candidate => candidate.sportKey === 'soccer_epl');
assert.ok(epl, 'EPL configuration should exist');
assert.equal(epl.sport, 'epl');
assert.equal(epl.fileName, 'epl');
assert.equal(epl.markets, 'h2h,totals');
assert.equal(epl.regions, 'us');
assert.equal(epl.fetchEveryMinutes, 5);
assert.equal(epl.preseasonSportKey, undefined);
assert.equal(estimateCredits(epl), 2);
assert.equal(isSportActive(epl, new Date('2026-08-20T00:00:00Z')), true);
assert.equal(isSportActive(epl, new Date('2026-05-31T23:59:59Z')), true);
assert.equal(isSportActive(epl, new Date('2026-06-01T00:00:00Z')), false);
assert.equal(isSportActive(epl, new Date('2026-07-19T00:00:00Z')), false);
assert.doesNotThrow(() => assertExpectedSportKey([
  { id: 'epl-1', sport_key: 'soccer_epl' }
], 'soccer_epl'));
assert.doesNotThrow(() => assertExpectedSportKey([], 'soccer_epl'));
assert.throws(
  () => assertExpectedSportKey([
    { id: 'epl-1', sport_key: 'soccer_epl' },
    { id: 'wcup-1', sport_key: 'soccer_fifa_world_cup' }
  ], 'soccer_epl'),
  /soccer_fifa_world_cup/
);
assert.throws(
  () => assertExpectedSportKey([
    { id: 'mls-1', sport_key: 'soccer_usa_mls' }
  ], 'soccer_epl'),
  /soccer_usa_mls/
);
const worldcup = SPORTS.find(candidate => candidate.sportKey === 'soccer_fifa_world_cup');
assert.ok(worldcup, 'World Cup configuration should remain separate');
assert.equal(worldcup.fileName, 'worldcup');
assert.notEqual(epl.fileName, worldcup.fileName);
assert.notEqual(epl.sportKey, worldcup.sportKey);
const eplSummary = buildSummarySport(epl, {
  sport: 'epl',
  gameCount: 10,
  completedAt
}, undefined, nowIso);
assert.equal(eplSummary.fileName, 'epl.json');
assert.equal(eplSummary.sport, 'epl');
assert.equal(eplSummary.gameCount, 10);
assert.equal(eplSummary.lastFetched, completedAt);
assert.equal(eplSummary.lastAttemptAt, completedAt);
assert.equal(eplSummary.lastAttemptStatus, 'success');
const failedEplSummary = buildSummarySport(epl, {
  sport: 'epl',
  error: { status: 503, message: 'provider failure' }
}, undefined, nowIso);
assert.equal(failedEplSummary.lastFetched, null);
assert.equal(failedEplSummary.gameCount, 0);
assert.equal(failedEplSummary.lastAttemptStatus, 'failed');
assert.notEqual(failedEplSummary.lastAttemptStatus, 'success');
const laLiga = SPORTS.find(candidate => candidate.sportKey === 'soccer_spain_la_liga');
assert.ok(laLiga, 'La Liga configuration should exist');
assert.equal(laLiga.sport, 'laliga');
assert.equal(laLiga.fileName, 'laliga');
assert.equal(laLiga.markets, 'h2h,totals');
assert.equal(laLiga.regions, 'us');
assert.equal(laLiga.fetchEveryMinutes, 5);
assert.equal(estimateCredits(laLiga), 2);
assert.equal(isSportActive(laLiga, new Date('2026-08-01T00:00:00Z')), true);
assert.equal(isSportActive(laLiga, new Date('2026-05-31T23:59:59Z')), true);
assert.equal(isSportActive(laLiga, new Date('2026-06-01T00:00:00Z')), false);
assert.equal(isSportActive(laLiga, new Date('2026-07-31T23:59:59Z')), false);
assert.equal(GAMMA_SERIES_BY_SPORT_KEY.soccer_spain_la_liga, '10193');
assert.doesNotThrow(() => assertExpectedSportKey([
  { id: 'laliga-1', sport_key: 'soccer_spain_la_liga' }
], 'soccer_spain_la_liga'));
assert.throws(
  () => assertExpectedSportKey([
    { id: 'epl-1', sport_key: 'soccer_epl' }
  ], 'soccer_spain_la_liga'),
  /soccer_epl/
);
const laLigaSummary = buildSummarySport(laLiga, {
  sport: 'laliga',
  gameCount: 10,
  completedAt
}, undefined, nowIso);
assert.equal(laLigaSummary.fileName, 'laliga.json');
assert.equal(laLigaSummary.sport, 'laliga');
assert.equal(laLigaSummary.gameCount, 10);
assert.equal(laLigaSummary.lastFetched, completedAt);
assert.notEqual(laLiga.fileName, epl.fileName);
assert.notEqual(laLiga.sportKey, epl.sportKey);
const ucl = SPORTS.find(candidate => candidate.sportKey === 'soccer_uefa_champs_league');
assert.ok(ucl, 'UCL configuration should exist');
assert.equal(ucl.sport, 'ucl');
assert.equal(ucl.fileName, 'ucl');
assert.equal(ucl.markets, 'h2h,totals');
assert.equal(ucl.regions, 'us');
assert.equal(ucl.fetchEveryMinutes, 5);
assert.equal(ucl.preseasonSportKey, undefined);
assert.equal(estimateCredits(ucl), 2);
assert.equal(ucl.markets.includes('spreads'), false);
assert.equal(ucl.markets.includes('to_qualify'), false);
assert.equal(ucl.markets.includes('outrights'), false);
assert.equal(isSportActive(ucl, new Date('2026-08-01T00:00:00Z')), true);
assert.equal(isSportActive(ucl, new Date('2026-10-31T12:00:00Z')), true);
assert.equal(isSportActive(ucl, new Date('2027-06-05T00:00:00Z')), true);
assert.equal(isSportActive(ucl, new Date('2027-06-06T23:59:59Z')), true);
assert.equal(isSportActive(ucl, new Date('2027-06-07T00:00:00Z')), false);
assert.equal(isSportActive(ucl, new Date('2026-07-31T23:59:59Z')), false);
assert.equal(isSportActive(ucl, new Date('2027-07-01T00:00:00Z')), false);
assert.equal(GAMMA_SERIES_BY_SPORT_KEY.soccer_uefa_champs_league, '10204');
assert.equal(GAMMA_SERIES_BY_SPORT_KEY.soccer_uefa_champs_league_women, undefined);
assert.doesNotThrow(() => assertExpectedSportKey([
  { id: 'ucl-1', sport_key: 'soccer_uefa_champs_league' }
], 'soccer_uefa_champs_league'));
assert.throws(
  () => assertExpectedSportKey([
    { id: 'ucl-w', sport_key: 'soccer_uefa_champs_league_women' }
  ], 'soccer_uefa_champs_league'),
  /soccer_uefa_champs_league_women/
);
assert.throws(
  () => assertExpectedSportKey([
    { id: 'ucl-1', sport_key: 'soccer_uefa_champs_league' },
    { id: 'epl-1', sport_key: 'soccer_epl' }
  ], 'soccer_uefa_champs_league'),
  /soccer_epl/
);
const uclSummary = buildSummarySport(ucl, {
  sport: 'ucl',
  gameCount: 18,
  completedAt
}, undefined, nowIso);
assert.equal(uclSummary.fileName, 'ucl.json');
assert.equal(uclSummary.sport, 'ucl');
assert.equal(uclSummary.gameCount, 18);
assert.notEqual(ucl.fileName, epl.fileName);
assert.notEqual(ucl.sportKey, epl.sportKey);
const ncaab = SPORTS.find(candidate => candidate.sportKey === 'basketball_ncaab');
assert.ok(ncaab, 'NCAAB configuration should exist');
assert.equal(ncaab.sport, 'ncaab');
assert.equal(ncaab.fileName, 'ncaab');
assert.equal(ncaab.markets, 'h2h,spreads,totals');
assert.equal(ncaab.regions, 'us');
assert.equal(ncaab.fetchEveryMinutes, 5);
assert.equal(ncaab.preseasonSportKey, undefined);
assert.equal(estimateCredits(ncaab), 3);
assert.equal(isSportActive(ncaab, new Date('2026-10-31T00:00:00Z')), true);
assert.equal(isSportActive(ncaab, new Date('2026-10-31T23:59:59Z')), true);
assert.equal(isSportActive(ncaab, new Date('2026-11-01T00:00:00Z')), true);
assert.equal(isSportActive(ncaab, new Date('2026-11-01T14:30:00Z')), true);
assert.equal(isSportActive(ncaab, new Date('2027-04-05T00:00:00Z')), true);
assert.equal(isSportActive(ncaab, new Date('2027-04-06T23:00:00Z')), true);
assert.equal(isSportActive(ncaab, new Date('2027-04-07T23:59:59Z')), true);
assert.equal(isSportActive(ncaab, new Date('2027-04-08T00:00:00Z')), false);
assert.equal(isSportActive(ncaab, new Date('2026-10-30T23:59:59Z')), false);
assert.equal(isSportActive(ncaab, new Date('2027-05-01T00:00:00Z')), false);
assert.equal(GAMMA_SERIES_BY_SPORT_KEY.basketball_ncaab, '10470');
assert.equal(GAMMA_SERIES_BY_SPORT_KEY.basketball_nba, '10345');
assert.equal(GAMMA_SERIES_BY_SPORT_KEY.icehockey_nhl, '10346');
assert.equal(GAMMA_SERIES_BY_SPORT_KEY.basketball_wncaab, undefined);
assert.equal(Object.values(GAMMA_SERIES_BY_SPORT_KEY).includes('39'), false);
assert.equal(Object.values(GAMMA_SERIES_BY_SPORT_KEY).includes('10471'), false);
assert.equal(Object.values(GAMMA_SERIES_BY_SPORT_KEY).includes('11240'), false);
assert.equal(
  SPORTS.some(candidate => (
    candidate.sportKey === 'basketball_wncaab'
    || candidate.preseasonSportKey === 'basketball_wncaab'
    || candidate.sportKey === 'soccer_uefa_champs_league_women'
    || candidate.preseasonSportKey === 'soccer_uefa_champs_league_women'
    || String(candidate.sportKey).includes('championship')
    || String(candidate.preseasonSportKey || '').includes('championship')
  )),
  false
);
assert.doesNotThrow(() => assertExpectedSportKey([
  { id: 'ncaab-1', sport_key: 'basketball_ncaab' }
], 'basketball_ncaab'));
assert.throws(
  () => assertExpectedSportKey([
    { id: 'wncaab-1', sport_key: 'basketball_wncaab' }
  ], 'basketball_ncaab'),
  /basketball_wncaab/
);
assert.throws(
  () => assertExpectedSportKey([
    { id: 'futures-1', sport_key: 'basketball_ncaab_championship_winner' }
  ], 'basketball_ncaab'),
  /basketball_ncaab_championship_winner/
);
const sourceRetractions = loadSourceEventRetractions();
const historicalObservation = sourceRetractions.find(row =>
  row.eventId === 'a595be90cfe89c2a497aec557184dcac'
  && row.originalSourceCommitSha === 'aa1634d68642a567848332da484d70ac6885daf5'
);
assert.deepEqual(historicalObservation, {
  eventId: 'a595be90cfe89c2a497aec557184dcac', sportKey: 'basketball_ncaab',
  homeTeam: 'Seattle Redhawks', awayTeam: 'Idaho State Bengals', commenceTime: '2026-11-17T21:00:14Z',
  reason: 'historical-odds-observation-withdrawn', historicalObservationOnly: true,
  originalSourceCommitSha: 'aa1634d68642a567848332da484d70ac6885daf5',
  originalSourceArtifactSha256: '4d39c2749ebe17db097ca2770f841abb07abe901354d32e049383048ced3b722',
  retiredSourceIdentities: []
});
const establishedHistoricalArtifacts = [
  ['aa1634d68642a567848332da484d70ac6885daf5', '4d39c2749ebe17db097ca2770f841abb07abe901354d32e049383048ced3b722'],
  ['73eafda63124797a0c31af28b8c41cda1aa78d31', 'b96a1474149387a07e84f24d7dea001c6eaa77bf2d4b8a2ad51e01158557f506'],
  ['9cad3aec3291b47e3e549419c47ac4bb0bc3dd22', 'ba9f8f7b720be41344b1b4e8983b9ed8cde6cb6d60aa8092e364f752c6e77750'],
];
for (const [commit, artifact] of establishedHistoricalArtifacts) {
  const row = sourceRetractions.find(candidate => (
    candidate.eventId === historicalObservation.eventId
    && candidate.originalSourceCommitSha === commit
  ));
  assert.deepEqual(row, {
    ...historicalObservation,
    originalSourceCommitSha: commit,
    originalSourceArtifactSha256: artifact,
  });
}
const fakeLedger = rows => ({ readFileSync: () => JSON.stringify({
  schemaVersion: 'odds-source-event-retractions-v1', retractions: rows
}) });
const appendedHistoricalObservation = {
  ...historicalObservation,
  originalSourceCommitSha: 'b'.repeat(40),
  originalSourceArtifactSha256: 'c'.repeat(64),
};
assert.deepEqual(
  loadSourceEventRetractions(fakeLedger([historicalObservation, appendedHistoricalObservation])),
  [historicalObservation, appendedHistoricalObservation],
  'A distinct exact historical artifact can be appended for the same withdrawn event.'
);
assert.throws(() => loadSourceEventRetractions(fakeLedger(Array(65).fill(historicalObservation))),
  /Invalid source-event retractions manifest/);

assert.throws(() => loadSourceEventRetractions(fakeLedger([historicalObservation, historicalObservation])),
  /Duplicate source-event retraction identity/);
assert.throws(() => loadSourceEventRetractions(fakeLedger([historicalObservation,
  { ...historicalObservation, originalSourceCommitSha: 'b'.repeat(40), homeTeam: 'Different Team' }])),
  /Duplicate source-event retraction identity/);
const laterEvent = { id: historicalObservation.eventId, sport_key: historicalObservation.sportKey,
  home_team: historicalObservation.homeTeam, away_team: historicalObservation.awayTeam,
  commence_time: historicalObservation.commenceTime };
assert.deepEqual(filterRetractedSourceEvents('basketball_ncaab', [laterEvent]), [laterEvent],
  'Historical evidence must not suppress a later reappearing provider event.');
assert.deepEqual(filterRetractedSourceEvents('basketball_ncaab', [{ ...laterEvent, commence_time: '2026-11-18T21:00:14Z' }]),
  [{ ...laterEvent, commence_time: '2026-11-18T21:00:14Z' }],
  'A later changed provider event must remain eligible for ordinary matching.');
assert.deepEqual(
  sourceRetractions.find(retraction => retraction.eventId === '0039563fd667f48d9f7345c620c428bf'),
  {
    eventId: '0039563fd667f48d9f7345c620c428bf',
    sportKey: 'basketball_ncaab',
    homeTeam: 'Youngstown St Penguins',
    awayTeam: 'Marshall Thundering Herd',
    commenceTime: '2026-11-14T18:02:17Z',
    reason: 'provider-orphaned-event-without-authoritative-schedule-fixture',
    retiredSourceIdentities: [{ commenceTime: '2026-11-14T23:00:00Z' }]
  },
  'The Marshall–Youngstown correction must preserve both the current and retired immutable identities.'
);
assert.deepEqual(
  sourceRetractions.find(retraction => retraction.eventId === 'e41ff6ae9ddb0861ae1a4c8b4aacdc95'),
  {
    eventId: 'e41ff6ae9ddb0861ae1a4c8b4aacdc95',
    sportKey: 'basketball_ncaab',
    homeTeam: 'UTEP Miners',
    awayTeam: 'Florida A&M Rattlers',
    commenceTime: '2026-11-16T01:00:00Z',
    reason: 'provider-orphaned-event-without-authoritative-schedule-fixture',
    retiredSourceIdentities: []
  },
  'The Florida A&M–UTEP orphan must remain an exact, sealed source retraction.'
);
const retainedSourceEvent = {
  id: 'retained-ncaab-event', sport_key: 'basketball_ncaab',
  home_team: 'Home', away_team: 'Away', commence_time: '2026-11-15T00:00:00Z'
};
const retractedSourceEvent = {
  id: '4c8ff36306cdb83dce7459d1013c32ad', sport_key: 'basketball_ncaab',
  home_team: 'Utah Utes', away_team: 'Washington Huskies',
  commence_time: '2026-11-14T19:00:00Z'
};
assert.deepEqual(
  filterRetractedSourceEvents('basketball_ncaab', [retractedSourceEvent, retainedSourceEvent]),
  [retainedSourceEvent],
  'The published NCAAB tape must exclude only the exact sealed provider retraction.'
);
assert.deepEqual(
  filterRetractedSourceEvents('basketball_nba', [retractedSourceEvent, retainedSourceEvent]),
  [retractedSourceEvent, retainedSourceEvent],
  'A NCAAB retraction must never suppress another sport.'
);
assert.throws(
  () => filterRetractedSourceEvents('basketball_ncaab', [{
    ...retractedSourceEvent, home_team: 'Reused Home'
  }]),
  /reused source event identity/i,
  'A provider event-ID reuse must fail closed rather than inherit a stale retraction.'
);
const ncaabSummary = buildSummarySport(ncaab, {
  sport: 'ncaab',
  gameCount: 40,
  completedAt
}, undefined, nowIso);
assert.equal(ncaabSummary.fileName, 'ncaab.json');
assert.equal(ncaabSummary.sport, 'ncaab');
assert.equal(ncaabSummary.gameCount, 40);
assert.equal(ncaabSummary.regularSeasonGameCount, undefined);
assert.equal(ncaabSummary.preseasonGameCount, undefined);
const nfl = SPORTS.find(candidate => candidate.sportKey === 'americanfootball_nfl');
assert.ok(nfl, 'NFL configuration should exist');
assert.equal(isSportActive(nfl, new Date('2026-08-01T00:00:00Z')), true);
assert.equal(isSportActive(nfl, new Date('2026-07-31T23:59:59Z')), false);
assert.equal(nfl.preseasonSportKey, 'americanfootball_nfl_preseason');

const providerSports = parseAvailableSportKeys([
  { key: 'americanfootball_nfl', active: true },
  { key: 'americanfootball_nfl_preseason', active: true },
  { key: 'baseball_mlb', active: false }
]);
assert.deepEqual(
  [...providerSports].sort(),
  ['americanfootball_nfl', 'americanfootball_nfl_preseason']
);
assert.equal(isPreseasonActive(nfl, providerSports, new Date('2026-10-01T00:00:00Z')), true);
assert.equal(isPreseasonActive(nfl, new Set(), new Date('2026-08-15T00:00:00Z')), false);
assert.equal(isPreseasonActive(nfl, null, new Date('2026-08-01T00:00:00Z')), true);
assert.equal(isPreseasonActive(nfl, null, new Date('2026-09-09T23:59:59Z')), true);
assert.equal(isPreseasonActive(nfl, null, new Date('2026-09-10T00:00:00Z')), false);
assert.equal(isPreseasonActive(nfl, null, new Date('2026-07-31T23:59:59Z')), false);
assert.equal(estimateCredits({ ...nfl, includePreseason: false }), 3);
assert.equal(estimateCredits({ ...nfl, includePreseason: true }), 6);
const mlb = SPORTS.find(candidate => candidate.sportKey === 'baseball_mlb');
assert.ok(mlb, 'MLB configuration should exist');
assert.equal(mlb.regions, 'us');
assert.equal(estimateCredits(mlb), 6);
const wnba = SPORTS.find(candidate => candidate.sportKey === 'basketball_wnba');
assert.equal(estimateCredits(wnba), 3);

const nba = SPORTS.find(candidate => candidate.sportKey === 'basketball_nba');
const nhl = SPORTS.find(candidate => candidate.sportKey === 'icehockey_nhl');
for (const league of [nba, nhl]) {
  assert.ok(league);
  assert.equal(league.markets, 'h2h,spreads,totals');
  assert.equal(estimateCredits(league), 3);
  assert.equal(isSportActive(league, new Date('2026-10-03T00:00:00Z')), true);
  assert.equal(isSportActive(league, new Date('2027-01-15T00:00:00Z')), true);
  assert.equal(isSportActive(league, new Date('2027-06-15T00:00:00Z')), true);
  assert.equal(isSportActive(league, new Date('2027-07-15T00:00:00Z')), false);
}
assert.equal(isPreseasonActive(nba, new Set(['basketball_nba_preseason'])), true);
assert.equal(isPreseasonActive(nba, null, new Date('2026-10-03T00:00:00Z')), false);
assert.equal(estimateCredits({ ...nba, includePreseason: true }), 6);
assert.equal(nhl.preseasonSportKey, undefined);
const compactOdds = JSON.parse(serializeCoreOdds([{
  id: 'event', sport_key: 'icehockey_nhl', privateProviderDump: { veryLarge: 'raw' },
  bookmakers: [{ key: 'draftkings', last_update: nowIso, opaque: { raw: true },
    markets: [{ key: 'spreads', last_update: nowIso, raw: 'discard',
      outcomes: [{ name: 'Boston Bruins', point: -1.5, price: 130, sid: 'selection', raw: [1, 2, 3] }]
    }]
  }]
}]));
assert.equal(JSON.stringify(compactOdds).includes('raw'), false);
assert.equal(compactOdds[0].bookmakers[0].markets[0].outcomes[0].point, -1.5);
assert.equal(compactOdds[0].bookmakers[0].markets[0].outcomes[0].sid, 'selection');
assert.throws(() => serializeCoreOdds([{ id: { raw: 'wrong type' } }]), /Invalid core odds field/);

const regularGame = {
  id: 'regular-later',
  sport_key: 'americanfootball_nfl',
  commence_time: '2026-09-10T00:15:00Z'
};
const preseasonGame = {
  id: 'preseason-earlier',
  sport_key: 'americanfootball_nfl_preseason',
  commence_time: '2026-08-13T23:00:00Z'
};
const duplicateRegular = {
  id: 'duplicate',
  sport_key: 'americanfootball_nfl',
  commence_time: '2026-09-01T00:00:00Z'
};
const duplicatePreseason = {
  id: 'duplicate',
  sport_key: 'americanfootball_nfl_preseason',
  commence_time: '2026-09-01T00:00:00Z'
};
const mergedNfl = mergeOddsGames(
  [regularGame, duplicateRegular],
  [duplicatePreseason, preseasonGame]
);
assert.deepEqual(
  mergedNfl.map(game => game.id),
  ['preseason-earlier', 'duplicate', 'regular-later']
);
assert.equal(mergedNfl.length, 3);
assert.equal(mergedNfl[0].sport_key, 'americanfootball_nfl_preseason');
assert.equal(mergedNfl[1].sport_key, 'americanfootball_nfl_preseason');
assert.deepEqual(countNflGamesByFeed(mergedNfl), {
  regularSeasonGameCount: 1,
  preseasonGameCount: 2
});

const usDraftKings = { key: 'draftkings', title: 'DraftKings', last_update: '2026-09-01T00:00:00Z' };
const usFanDuel = { key: 'fanduel', title: 'FanDuel', last_update: '2026-09-01T00:00:00Z' };
const stalePolymarket = { key: 'polymarket', title: 'Polymarket', last_update: '2026-08-31T00:00:00Z' };
const livePolymarket = {
  key: 'polymarket',
  title: 'Polymarket',
  last_update: '2026-09-01T01:00:00Z',
  markets: [{ key: 'h2h', outcomes: [{ name: 'Home', price: -105, sid: 'pm-1' }] }]
};
const sharedUsGame = {
  id: 'shared',
  sport_key: 'soccer_epl',
  commence_time: '2026-09-12T14:00:00Z',
  home_team: 'Arsenal',
  away_team: 'Chelsea',
  bookmakers: [usDraftKings]
};
const usOnlyGame = {
  id: 'us-only',
  sport_key: 'soccer_epl',
  commence_time: '2026-09-13T14:00:00Z',
  home_team: 'Liverpool',
  away_team: 'Everton',
  bookmakers: [usFanDuel]
};
const polymarketSharedGame = {
  id: 'shared',
  sport_key: 'soccer_epl',
  commence_time: '2099-01-01T00:00:00Z',
  home_team: 'Wrong Home',
  away_team: 'Wrong Away',
  bookmakers: [livePolymarket]
};
const polymarketOnlyGame = {
  id: 'poly-only',
  sport_key: 'soccer_epl',
  commence_time: '2026-09-14T14:00:00Z',
  bookmakers: [livePolymarket]
};
const mergedBooks = mergePolymarketBookmakers(
  [sharedUsGame, usOnlyGame],
  [polymarketSharedGame, polymarketOnlyGame]
);
assert.equal(mergedBooks.length, 2);
assert.equal(mergedBooks[0].id, 'shared');
assert.equal(mergedBooks[0].commence_time, sharedUsGame.commence_time);
assert.equal(mergedBooks[0].home_team, 'Arsenal');
assert.equal(mergedBooks[0].sport_key, 'soccer_epl');
assert.deepEqual(mergedBooks[0].bookmakers.map(book => book.key), ['draftkings', 'polymarket']);
assert.equal(mergedBooks[0].bookmakers[1].markets[0].outcomes[0].sid, 'pm-1');
assert.equal(mergedBooks[1].id, 'us-only');
assert.deepEqual(mergedBooks[1].bookmakers, [usFanDuel]);
assert.equal(mergedBooks.some(game => game.id === 'poly-only'), false);

const replacedPolymarket = mergePolymarketBookmakers(
  [{ ...sharedUsGame, bookmakers: [usDraftKings, stalePolymarket] }],
  [polymarketSharedGame]
);
assert.deepEqual(replacedPolymarket[0].bookmakers.map(book => book.key), ['draftkings', 'polymarket']);
assert.equal(replacedPolymarket[0].bookmakers[1].last_update, livePolymarket.last_update);

const emptyPolymarketMerge = mergePolymarketBookmakers([sharedUsGame, usOnlyGame], []);
assert.equal(emptyPolymarketMerge[0], sharedUsGame);
assert.equal(emptyPolymarketMerge[1], usOnlyGame);

const usParams = buildUsOddsParams({ markets: 'h2h,spreads,totals', regions: DEFAULT_REGIONS });
assert.equal(usParams.regions, 'us');
assert.equal(usParams.oddsFormat, 'american');
assert.equal(usParams.dateFormat, 'iso');
assert.equal(usParams.bookmakers, undefined);
assert.equal(Object.hasOwn(usParams, 'bookmakers'), false);

const arsenalTeam = { name: 'Arsenal FC', alias: 'Arsenal', abbreviation: 'ars' };
const chelseaTeam = { name: 'Chelsea FC', alias: 'Chelsea', abbreviation: 'che' };
assert.equal(teamMatches('Arsenal', arsenalTeam), true);
assert.equal(teamMatches('Brighton and Hove Albion', {
  name: 'Brighton & Hove Albion FC',
  alias: 'Brighton',
  abbreviation: 'bha'
}), true);
assert.equal(teamMatches('Iowa State Cyclones', {
  name: 'Cyclones',
  alias: 'Iowa State',
  abbreviation: 'iowast'
}), true);
assert.equal(teamMatches('Iowa State Cyclones', {
  name: 'Bobcats',
  alias: 'Texas State',
  abbreviation: 'txst'
}), false);
assert.equal(teamMatches('Miami Hurricanes', {
  name: 'Hurricanes',
  alias: 'Miami (FL)',
  abbreviation: 'mia'
}), true);
assert.equal(teamMatches('Miami Hurricanes', {
  name: 'RedHawks',
  alias: 'Miami (OH)',
  abbreviation: 'miaoh'
}), false);
assert.equal(teamMatches('Chicago Blackhawks', {
  name: 'Blackhawks',
  alias: 'Blackhawks',
  abbreviation: 'chi'
}), true);
assert.equal(teamMatches('Boston Bruins', {
  name: 'Blackhawks',
  alias: 'Blackhawks',
  abbreviation: 'chi'
}), false);
assert.equal(teamMatches('Portland Trail Blazers', {
  name: 'Trail Blazers',
  alias: 'Trail Blazers',
  abbreviation: 'por'
}), true);
assert.equal(teamMatches('Atletico Madrid', {
  name: 'Club Atlético de Madrid',
  alias: 'Atlético',
  abbreviation: 'mad'
}), true);
assert.equal(isPrimaryGammaGameEvent({
  slug: 'epl-ars-che-2026-09-12',
  teams: [arsenalTeam, chelseaTeam]
}), true);
assert.equal(isPrimaryGammaGameEvent({
  slug: 'epl-ars-che-2026-09-12-halftime-result',
  teams: [arsenalTeam, chelseaTeam]
}), false);

const gammaEplEvent = {
  id: 'gamma-epl-1',
  slug: 'epl-ars-che-2026-09-12',
  startTime: sharedUsGame.commence_time,
  teams: [arsenalTeam, chelseaTeam],
  markets: [
    {
      sportsMarketType: 'moneyline',
      groupItemTitle: 'Arsenal FC',
      outcomes: '["Yes","No"]',
      outcomePrices: '["0.4","0.6"]',
      clobTokenIds: '["tok-ars","tok-ars-no"]',
      bestBid: 0.39,
      bestAsk: 0.41
    },
    {
      sportsMarketType: 'moneyline',
      groupItemTitle: 'Draw (Arsenal FC vs. Chelsea FC)',
      question: 'Will Arsenal FC vs. Chelsea FC end in a draw?',
      outcomes: '["Yes","No"]',
      outcomePrices: '["0.3","0.7"]',
      clobTokenIds: '["tok-draw","tok-draw-no"]'
    },
    {
      sportsMarketType: 'moneyline',
      groupItemTitle: 'Chelsea FC',
      outcomes: '["Yes","No"]',
      outcomePrices: '["0.3","0.7"]',
      clobTokenIds: '["tok-che","tok-che-no"]'
    },
    {
      sportsMarketType: 'totals',
      groupItemTitle: 'O/U 2.5',
      line: 2.5,
      outcomes: '["Over","Under"]',
      outcomePrices: '["0.52","0.48"]',
      clobTokenIds: '["tok-ov","tok-un"]'
    }
  ]
};
const gammaHalftimeEvent = {
  ...gammaEplEvent,
  id: 'gamma-epl-ht',
  slug: 'epl-ars-che-2026-09-12-halftime-result'
};
const gammaMerged = mergeGammaPolymarketBookmakers(
  [sharedUsGame, usOnlyGame],
  [gammaEplEvent, gammaHalftimeEvent],
  'h2h,totals'
);
assert.equal(gammaMerged.length, 2);
assert.equal(gammaMerged[0].id, 'shared');
assert.equal(gammaMerged[0].home_team, 'Arsenal');
assert.deepEqual(gammaMerged[0].bookmakers.map(book => book.key), ['draftkings', 'polymarket']);
const gammaBook = gammaMerged[0].bookmakers[1];
assert.equal(gammaBook.sid, 'gamma-epl-1');
assert.deepEqual(gammaBook.markets.map(market => market.key), ['h2h', 'totals']);
assert.deepEqual(gammaBook.markets[0].outcomes.map(outcome => outcome.name), [
  'Arsenal',
  'Draw',
  'Chelsea'
]);
assert.equal(gammaBook.markets[0].outcomes[0].sid, 'tok-ars');
assert.equal(gammaBook.markets[0].outcomes[1].sid, 'tok-draw');
assert.equal(gammaBook.markets[1].outcomes[0].point, 2.5);
assert.deepEqual(gammaMerged[1].bookmakers, [usFanDuel]);

const uclMoreMarkets = mergeGammaPolymarketBookmakers(
  [sharedUsGame],
  [
    {
      ...gammaEplEvent,
      id: 'gamma-ucl-1',
      slug: 'ucl-ars-bay-2026-09-12',
      markets: gammaEplEvent.markets.filter(market => market.sportsMarketType === 'moneyline')
    },
    {
      id: 'gamma-ucl-more',
      slug: 'ucl-ars-bay-2026-09-12-more-markets',
      startTime: sharedUsGame.commence_time,
      teams: [arsenalTeam, chelseaTeam],
      markets: [
        {
          sportsMarketType: 'spreads',
          line: -1.5,
          outcomes: '["Arsenal FC","Chelsea FC"]',
          outcomePrices: '["0.5","0.5"]',
          clobTokenIds: '["tok-spread-a","tok-spread-b"]'
        },
        {
          sportsMarketType: 'totals',
          line: 2.5,
          outcomes: '["Over","Under"]',
          outcomePrices: '["0.51","0.49"]',
          clobTokenIds: '["tok-over","tok-under"]'
        },
        {
          sportsMarketType: 'to_qualify',
          groupItemTitle: 'Arsenal FC',
          outcomes: '["Yes","No"]',
          outcomePrices: '["0.6","0.4"]'
        }
      ]
    }
  ],
  'h2h,totals'
);
const uclMoreBook = uclMoreMarkets[0].bookmakers.find(book => book.key === 'polymarket');
assert.deepEqual(uclMoreBook.markets.map(market => market.key), ['h2h', 'totals']);
assert.equal(uclMoreBook.markets[0].outcomes.some(outcome => outcome.name === 'Draw'), true);
assert.equal(uclMoreBook.markets[1].outcomes[0].point, 2.5);
assert.equal(JSON.stringify(uclMoreBook).includes('to_qualify'), false);

const nextDaySameTeams = mergeGammaPolymarketBookmakers(
  [sharedUsGame],
  [{ ...gammaEplEvent, startTime: '2026-09-13T14:00:00Z' }],
  'h2h'
);
assert.deepEqual(nextDaySameTeams[0].bookmakers, [usDraftKings]);

const ambiguousGamma = mergeGammaPolymarketBookmakers(
  [sharedUsGame],
  [
    gammaEplEvent,
    { ...gammaEplEvent, id: 'gamma-epl-2', slug: 'epl-ars-che-2026-09-12' }
  ],
  'h2h'
);
assert.deepEqual(ambiguousGamma[0].bookmakers, [usDraftKings]);

const nflUsGameForGamma = {
  id: 'nfl-1',
  sport_key: 'americanfootball_nfl',
  commence_time: '2026-09-20T17:00:00Z',
  home_team: 'Chicago Bears',
  away_team: 'Minnesota Vikings',
  bookmakers: [usDraftKings]
};
const gammaNflEvent = {
  id: 'gamma-nfl-1',
  slug: 'nfl-min-chi-2026-09-20',
  startTime: '2026-09-20T17:00:00Z',
  teams: [
    { name: 'Minnesota Vikings', alias: 'Vikings', abbreviation: 'min', ordering: 'away' },
    { name: 'Chicago Bears', alias: 'Bears', abbreviation: 'chi', ordering: 'home' }
  ],
  markets: [
    {
      sportsMarketType: 'moneyline',
      outcomes: '["Vikings","Bears"]',
      outcomePrices: '["0.34","0.66"]',
      clobTokenIds: '["tok-min","tok-chi"]'
    },
    {
      sportsMarketType: 'spreads',
      groupItemTitle: 'Spread -3.5',
      line: -3.5,
      outcomes: '["Bears","Vikings"]',
      outcomePrices: '["0.51","0.49"]',
      clobTokenIds: '["tok-chi-spread","tok-min-spread"]'
    }
  ]
};
const nflGammaMerged = mergeGammaPolymarketBookmakers(
  [nflUsGameForGamma],
  [gammaNflEvent],
  'h2h,spreads,totals'
);
const nflGammaBook = nflGammaMerged[0].bookmakers[1];
assert.equal(nflGammaBook.key, 'polymarket');
assert.deepEqual(
  nflGammaBook.markets.find(market => market.key === 'h2h').outcomes.map(outcome => (
    { name: outcome.name, sid: outcome.sid }
  )),
  [
    { name: 'Minnesota Vikings', sid: 'tok-min' },
    { name: 'Chicago Bears', sid: 'tok-chi' }
  ]
);
const nflSpread = nflGammaBook.markets.find(market => market.key === 'spreads');
assert.equal(nflSpread.outcomes.find(outcome => outcome.name === 'Chicago Bears').point, -3.5);
assert.equal(nflSpread.outcomes.find(outcome => outcome.name === 'Minnesota Vikings').point, 3.5);

const unknownQuota = selectSportsWithinQuota([epl], null);
assert.equal(unknownQuota.selected.length, 1);
assert.equal(unknownQuota.skipped.length, 0);
const fullQuota = selectSportsWithinQuota([epl], { remaining: 24 });
assert.equal(fullQuota.selected.length, 1);
assert.equal(fullQuota.skipped.length, 0);
const tightQuota = selectSportsWithinQuota([epl], { remaining: 22 });
assert.equal(tightQuota.selected.length, 1);
assert.equal(tightQuota.skipped.length, 0);
const noQuota = selectSportsWithinQuota([epl], { remaining: 21 });
assert.equal(noQuota.selected.length, 0);
assert.equal(noQuota.skipped.length, 1);
const bothLeaguesFit = selectSportsWithinQuota(
  [epl, { ...nfl, includePreseason: false }],
  { remaining: 26 }
);
assert.equal(bothLeaguesFit.selected.length, 2);
assert.equal(bothLeaguesFit.skipped.length, 0);

assert.equal(
  needsBaseballDirectFallback(
    [{ id: 'game-1' }, { id: 'game-2' }],
    [{ id: 'game-1' }, { id: 'game-2' }]
  ),
  false,
  'complete event-ID odds should not spend credits on the direct fallback'
);
assert.equal(
  needsBaseballDirectFallback(
    [{ id: 'game-1' }, { id: 'game-2' }],
    [{ id: 'game-1' }]
  ),
  true,
  'an incomplete event-ID response should use the direct fallback'
);
assert.equal(
  needsBaseballDirectFallback([], []),
  true,
  'an empty events response should retain the direct fallback'
);

const nflSummary = buildSummarySport(nfl, {
  sport: 'NFL',
  gameCount: 3,
  completedAt,
  regularSeasonGameCount: 1,
  preseasonGameCount: 2
}, undefined, nowIso);
assert.equal(nflSummary.gameCount, 3);
assert.equal(nflSummary.regularSeasonGameCount, 1);
assert.equal(nflSummary.preseasonGameCount, 2);
const failedNflSummary = buildSummarySport(nfl, {
  sport: 'NFL',
  error: { status: 503, message: 'preseason unavailable' }
}, {
  gameCount: 285,
  regularSeasonGameCount: 272,
  preseasonGameCount: 13,
  lastFetched: previous.lastFetched
}, nowIso);
assert.equal(failedNflSummary.gameCount, 285);
assert.equal(failedNflSummary.regularSeasonGameCount, 272);
assert.equal(failedNflSummary.preseasonGameCount, 13);
assert.equal(failedNflSummary.lastAttemptStatus, 'failed');
const fiveMinuteSport = { fetchEveryMinutes: 5 };
const cadenceNow = new Date('2026-08-02T16:05:00.000Z');
assert.equal(
  isSportDue(fiveMinuteSport, '2026-08-02T16:03:00.000Z', cadenceNow),
  false
);
assert.equal(
  isSportDue(fiveMinuteSport, '2026-08-02T16:02:00.000Z', cadenceNow),
  true
);
assert.equal(getLastFetchStartedAt(previous), previous.lastFetched);
assert.equal(getLastFetchStartedAt(skippedAfterFailure), nowIso);
assert.equal(getLastFetchStartedAt({ lastFetchStartedAt: 'bad-date', lastFetched: completedAt }), completedAt);
assert.equal(getLastFetchStartedAt({ lastFetched: 'bad-date' }), null);
assert.equal(isSportDue(fiveMinuteSport, 'bad-date', cadenceNow), true);
assert.equal(isSportDue(fiveMinuteSport, getLastFetchStartedAt(firstFailure), cadenceNow), true);
const cadenceBoundary = new Date('2026-08-02T16:02:30.000Z');
assert.equal(isSportDue(fiveMinuteSport, getLastFetchStartedAt(forcedFailure), cadenceBoundary), true);
assert.equal(isSportDue(fiveMinuteSport, completedAt, cadenceBoundary), false);
assert.equal(isSportDue(fiveMinuteSport, getLastFetchStartedAt(success), new Date(cadenceBoundary.getTime() - 1)), false);

async function testFetchCompletionTimestamps() {
  const providerUpdatedAt = '2026-08-02T16:00:03Z';
  const marketUpdatedAt = '2026-08-02T16:00:04Z';
  const gammaObservedAt = '2026-08-02T16:00:06.789Z';
  const gammaQuoteTimestamp = '2026-08-02T16:00:06Z';
  const providerBook = {
    ...usDraftKings,
    last_update: providerUpdatedAt,
    markets: [{ key: 'h2h', last_update: marketUpdatedAt }]
  };
  const game = { ...sharedUsGame, bookmakers: [providerBook] };
  const configs = [epl, { ...nfl, includePreseason: true }, mlb];
  for (const [index, config] of configs.entries()) {
    let clock = nowIso;
    const finishedAt = config === epl ? '2026-08-02T16:00:06.950Z'
      : new Date(Date.parse(completedAt) + 1000 * index).toISOString();
    const writes = [];
    const result = await fetchOdds(config, {
      now: () => new Date(clock),
      fetchRequest: async (url, params) => {
        if (url.includes('gamma-api.polymarket.com')) {
          if (params.offset === 0) {
            clock = marketUpdatedAt;
            return { data: [gammaEplEvent, ...Array(99).fill(null)], headers: {} };
          }
          assert.equal(params.offset, 100);
          clock = gammaObservedAt;
          return { data: [], headers: {} };
        }
        clock = marketUpdatedAt;
        return { data: config === epl ? [game] : [], headers: {} };
      },
      writeFile: (_filePath, contents) => {
        writes.push(JSON.parse(contents));
        clock = finishedAt;
      }
    });
    assert.equal(result.error, undefined);
    assert.equal(writes.length, 1);
    assert.equal(result.completedAt, finishedAt);
    const summary = buildSummarySport(config, result, undefined, nowIso);
    assert.equal(summary.lastFetched, finishedAt);
    assert.equal(summary.lastFetchStartedAt, nowIso);
    assert.equal(summary.lastAttemptAt, finishedAt, 'The successful per-league receipt and artifact completion clock must agree.');
    if (config === epl) {
      const [usBook, gammaBook] = writes[0][0].bookmakers;
      assert.deepEqual(usBook, providerBook);
      assert.equal(gammaBook.last_update, gammaQuoteTimestamp);
      assert.ok(gammaBook.markets.length > 0);
      assert.ok(gammaBook.markets.every(market => market.last_update === gammaQuoteTimestamp));
      assert.ok(Date.parse(gammaObservedAt) < Date.parse(summary.lastFetched));
      const gitCommitSecond = Math.floor(Date.parse(summary.lastFetched) / 1000) * 1000;
      assert.ok(Date.parse(gammaBook.last_update) <= gitCommitSecond);
    } else {
      assert.deepEqual(writes[0], []);
      assert.equal(summary.gameCount, 0);
    }
  }

  const failedWrite = await fetchOdds(epl, {
    now: () => new Date(completedAt),
    fetchRequest: async () => ({ data: [], headers: {} }),
    writeFile: () => { throw new Error('synthetic disk failure'); }
  });
  assert.equal(failedWrite.error.message, 'synthetic disk failure');
  assert.equal(failedWrite.completedAt, undefined);
  const summary = buildSummarySport(epl, failedWrite, eplSummary, laterAttempt);
  assert.equal(summary.lastFetched, completedAt);
  assert.equal(summary.lastFetchStartedAt, nowIso);
}

function testAllQuotaSkippedReceipt() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'odds-quota-test-'));
  try {
    const oddsDirectory = path.join(directory, 'odds');
    fs.mkdirSync(oddsDirectory);
    const bytes = JSON.stringify([sharedUsGame]);
    const receipt = { ...eplSummary, gameCount: 1 };
    const sourceParent = 'a'.repeat(40);
    const previousEntry = {
      generation: 1, kind: 'available', sourceParent,
      observedAtUtc: completedAt, artifactSha256: artifactDigest(bytes)
    };
    const summaryPath = path.join(oddsDirectory, 'summary.json');
    fs.writeFileSync(path.join(oddsDirectory, 'epl.json'), bytes);
    fs.writeFileSync(summaryPath, JSON.stringify({
      lastUpdated: completedAt,
      status: 'healthy',
      sports: [receipt],
      publication: { version: 1, sourceParent, leagues: { 'epl.json': previousEntry } }
    }));
    const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
    git('init', '-q', '--initial-branch=main');
    git('add', 'odds/');
    git('-c', 'user.name=Quota fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Quota fixture');
    const parent = git('rev-parse', 'HEAD');

    const preload = path.join(directory, 'mock-provider.js');
    fs.writeFileSync(preload, `
const NativeDate = Date;
const time = NativeDate.parse(${JSON.stringify(laterAttempt)});
globalThis.Date = class extends NativeDate {
  constructor(...args) { super(...(args.length ? args : [time])); }
  static now() { return time; }
};
globalThis.fetch = async url => {
  require('node:fs').appendFileSync('requests.log', url.pathname + '\\n');
  if (url.pathname !== '/v4/sports/') throw new Error('Unexpected request');
  return { ok: true, status: 200, text: async () => '[]', headers: new Map([
    ['x-requests-remaining', '10'], ['x-requests-used', '90'], ['x-requests-last', '0']
  ]) };
};
`);
    const result = spawnSync(process.execPath, ['--require', preload, require.resolve('./fetch-odds')], {
      cwd: directory, encoding: 'utf8', timeout: 10000,
      env: { ...process.env, GITHUB_ACTIONS: 'true', ODDS_PUBLICATION_PARENT: parent,
        FORCE_FETCH: 'true', ODDS_API_KEY: 'test-key', ODDS_API_QUOTA_RESERVE_CREDITS: '20' }
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(directory, 'requests.log'), 'utf8'), '/v4/sports/\n');
    const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    assert.equal(summary.lastUpdated, laterAttempt);
    assert.equal(summary.status, 'degraded');
    assert.deepEqual(summary.quota, { remaining: 10, used: 90, lastRequestCost: 0, reserveCredits: 20 });
    assert.deepEqual(summary.sports.find(row => row.fileName === 'epl.json'), receipt);
    assert.equal(summary.publication.sourceParent, parent);
    assert.deepEqual(summary.publication.leagues['epl.json'], previousEntry);
    assert.equal(fs.readFileSync(path.join(oddsDirectory, 'epl.json'), 'utf8'), bytes);
    git('add', 'odds/');
    const validation = spawnSync(process.execPath,
      [path.join(__dirname, 'scripts', 'validate-staged-publication.js'), parent],
      { cwd: directory, encoding: 'utf8' });
    assert.equal(validation.status, 0, validation.stderr);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

testAllQuotaSkippedReceipt();

function testConcurrentQuotaReceipts() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'odds-quota-order-'));
  try {
    const preload = path.join(root, 'mock-provider.js');
    fs.writeFileSync(preload, `
const assert = require('node:assert/strict');
const NativeDate = Date;
const time = NativeDate.parse(${JSON.stringify(laterAttempt)});
globalThis.Date = class extends NativeDate {
  constructor(...args) { super(...(args.length ? args : [time])); }
  static now() { return time; }
};
const scenario = process.env.QUOTA_FIXTURE_SCENARIO;
let sportsReads = 0;
let collectionBodies = 0;
let releaseEpl;
const eplReady = new Promise(resolve => { releaseEpl = resolve; });
function response(data, remaining, used, last, beforeBody = async () => {}) {
  return { ok: true, status: 200, text: async () => {
    await beforeBody();
    return JSON.stringify(data);
  }, headers: new Map([
    ['x-requests-remaining', String(remaining)], ['x-requests-used', String(used)],
    ['x-requests-last', String(last)]
  ]) };
}
globalThis.fetch = async url => {
  if (url.pathname === '/v4/sports/') {
    if (++sportsReads === 1) return response([], 24, 76, 0);
    assert.equal(sportsReads, 2);
    assert.equal(collectionBodies, 2);
    if (scenario === 'failed-check') throw new Error('Final quota read unavailable');
    if (scenario === 'reset') return response([], 100, 0, 0);
    return response([], 19, 81, 0);
  }
  if (url.pathname === '/v4/sports/soccer_epl/odds/') {
    await eplReady;
    const data = scenario === 'failed-check' ? { invalid: true } : [${JSON.stringify(sharedUsGame)}];
    return response(data, 20, 80, 2, async () => { collectionBodies++; });
  }
  if (url.pathname === '/v4/sports/soccer_spain_la_liga/odds/') {
    return response([${JSON.stringify({ ...sharedUsGame, id: 'laliga-quota-fixture', sport_key: laLiga.sportKey })}],
      22, 78, 2, async () => {
        releaseEpl();
        await new Promise(resolve => setTimeout(resolve, 10));
        collectionBodies++;
      });
  }
  if (url.hostname === 'gamma-api.polymarket.com') return response([], 1, 99, 99);
  throw new Error('Unexpected request: ' + url.pathname);
};
`);
    for (const [scenario, remaining, used] of [['confirmed', 19, 81], ['reset', 100, 0], ['failed-check', 20, 80]]) {
      const directory = path.join(root, scenario);
      fs.mkdirSync(path.join(directory, 'odds'), { recursive: true });
      const summaryPath = path.join(directory, 'odds', 'summary.json');
      fs.writeFileSync(summaryPath, JSON.stringify({ sports: [] }));
      const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
      git('init', '-q', '--initial-branch=main');
      git('add', 'odds/');
      git('-c', 'user.name=Quota fixture', '-c', 'user.email=fixture@example.invalid',
        '-c', 'commit.gpgSign=false', 'commit', '-qm', 'Quota fixture');
      const parent = git('rev-parse', 'HEAD');
      const result = spawnSync(process.execPath, ['--require', preload, require.resolve('./fetch-odds')], {
        cwd: directory, encoding: 'utf8', timeout: 10000,
        env: { ...process.env, GITHUB_ACTIONS: 'true', ODDS_PUBLICATION_PARENT: parent,
          FORCE_FETCH: 'true', ODDS_API_KEY: 'test-key', ODDS_API_QUOTA_RESERVE_CREDITS: '20',
          QUOTA_FIXTURE_SCENARIO: scenario }
      });
      assert.equal(result.status, 0, result.stderr);
      const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
      assert.deepEqual(summary.quota, { remaining, used, lastRequestCost: 2, reserveCredits: 20 }, scenario);
      assert.equal(summary.sports.find(row => row.fileName === 'epl.json').lastAttemptStatus,
        scenario === 'failed-check' ? 'failed' : 'success');
      assert.equal(summary.sports.find(row => row.fileName === 'laliga.json').lastAttemptStatus, 'success');
      git('add', 'odds/');
      const validation = spawnSync(process.execPath,
        [path.join(__dirname, 'scripts', 'validate-staged-publication.js'), parent],
        { cwd: directory, encoding: 'utf8' });
      assert.equal(validation.status, 0, validation.stderr);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

testConcurrentQuotaReceipts();

async function testNflPublication() {
  const writes = [];
  const result = await fetchNflOdds(
    { ...nfl, includePreseason: true },
    {
      fetchRequest: async url => ({
        data: url.includes('nfl_preseason') ? [] : [regularGame],
        headers: {}
      }),
      writeFile: (filePath, contents) => writes.push({ filePath, contents })
    }
  );
  assert.equal(result.gameCount, 1);
  assert.equal(result.regularSeasonGameCount, 1);
  assert.equal(result.preseasonGameCount, 0);
  assert.equal(writes.length, 1);
  assert.deepEqual(JSON.parse(writes[0].contents), [regularGame]);

  let partialFailureWrites = 0;
  await assert.rejects(
    fetchNflOdds(
      { ...nfl, includePreseason: true },
      {
        fetchRequest: async url => {
          if (url.includes('nfl_preseason')) {
            throw new Error('preseason provider failure');
          }
          return { data: [regularGame], headers: {} };
        },
        writeFile: () => { partialFailureWrites += 1; }
      }
    ),
    /preseason provider failure/
  );
  assert.equal(partialFailureWrites, 0);
}

async function testPolymarketFetchAndMerge() {
  const nflRequests = [];
  const nflWrites = [];
  const nflUsGame = {
    ...nflUsGameForGamma,
    bookmakers: [usDraftKings]
  };
  const nflResult = await fetchNflOdds(
    { ...nfl, includePreseason: false },
    {
      fetchRequest: async (url, params) => {
        nflRequests.push({ url, params });
        if (String(url).includes('gamma-api.polymarket.com')) {
          return { data: [gammaNflEvent], headers: {} };
        }
        return { data: [nflUsGame], headers: { 'x-requests-remaining': '90' } };
      },
      writeFile: (filePath, contents) => nflWrites.push({ filePath, contents })
    }
  );
  assert.equal(nflRequests.length, 2);
  assert.equal(nflRequests[0].params.regions, 'us');
  assert.equal(Object.hasOwn(nflRequests[0].params, 'bookmakers'), false);
  assert.equal(nflRequests[1].url.includes('gamma-api.polymarket.com/events'), true);
  assert.equal(nflRequests[1].params.series_id, '12185');
  assert.equal(Object.hasOwn(nflRequests[1].params, 'bookmakers'), false);
  assert.equal(nflResult.gameCount, 1);
  const nflPublished = JSON.parse(nflWrites[0].contents);
  assert.equal(nflPublished[0].commence_time, nflUsGame.commence_time);
  assert.deepEqual(nflPublished[0].bookmakers.map(book => book.key), ['draftkings', 'polymarket']);
  assert.equal(
    nflPublished[0].bookmakers[1].markets[0].outcomes[0].sid,
    'tok-min'
  );

  const eplRequests = [];
  const eplWrites = [];
  const eplResult = await fetchOdds(
    { ...epl },
    {
      fetchRequest: async (url, params) => {
        eplRequests.push({ url, params });
        if (String(url).includes('gamma-api.polymarket.com')) {
          return { data: [gammaEplEvent, gammaHalftimeEvent], headers: {} };
        }
        return { data: [sharedUsGame, usOnlyGame], headers: {} };
      },
      writeFile: (filePath, contents) => eplWrites.push({ filePath, contents })
    }
  );
  assert.equal(eplResult.error, undefined);
  assert.equal(eplResult.gameCount, 2);
  assert.equal(eplRequests[0].params.regions, 'us');
  assert.equal(Object.hasOwn(eplRequests[0].params, 'bookmakers'), false);
  assert.equal(eplRequests[1].params.series_id, '10188');
  const eplPublished = JSON.parse(eplWrites[0].contents);
  assert.equal(eplPublished.length, 2);
  assert.equal(eplPublished[0].home_team, 'Arsenal');
  assert.equal(eplPublished[0].bookmakers[1].key, 'polymarket');
  assert.equal(eplPublished[1].bookmakers.length, 1);
  assert.equal(eplPublished.some(game => game.id === 'poly-only'), false);

  const emptyPolyWrites = [];
  await fetchOdds(
    { ...epl },
    {
      fetchRequest: async (url) => {
        if (String(url).includes('gamma-api.polymarket.com')) return { data: [], headers: {} };
        return { data: [sharedUsGame, usOnlyGame], headers: {} };
      },
      writeFile: (_filePath, contents) => emptyPolyWrites.push(contents)
    }
  );
  const emptyPublished = JSON.parse(emptyPolyWrites[0]);
  assert.equal(emptyPublished.length, 2);
  assert.deepEqual(emptyPublished[1].bookmakers, [usFanDuel]);

  const failedPolyWrites = [];
  const failedPolyResult = await fetchOdds(
    { ...epl },
    {
      fetchRequest: async (url) => {
        if (String(url).includes('gamma-api.polymarket.com')) {
          const error = new Error('Request failed with status code 503');
          error.response = { status: 503, data: { message: 'unavailable' } };
          throw error;
        }
        return { data: [sharedUsGame], headers: {} };
      },
      writeFile: (_filePath, contents) => failedPolyWrites.push(contents)
    }
  );
  assert.equal(failedPolyResult.error, undefined);
  assert.equal(failedPolyResult.gameCount, 1);
  assert.deepEqual(JSON.parse(failedPolyWrites[0])[0].bookmakers, [usDraftKings]);

  const mlbRequests = [];
  const mlbWrites = [];
  const commenceTime = new Date(Date.now() + 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const mlbUsGame = {
    id: 'mlb-1',
    sport_key: 'baseball_mlb',
    commence_time: commenceTime,
    home_team: 'New York Yankees',
    away_team: 'Boston Red Sox',
    bookmakers: [usDraftKings]
  };
  const mlbGammaEvent = {
    id: 'gamma-mlb-1',
    slug: 'mlb-bos-nyy-2026-09-19',
    startTime: commenceTime,
    teams: [
      { name: 'Boston Red Sox', alias: 'Red Sox', abbreviation: 'bos' },
      { name: 'New York Yankees', alias: 'Yankees', abbreviation: 'nyy' }
    ],
    markets: [
      {
        sportsMarketType: 'moneyline',
        outcomes: '["Boston Red Sox","New York Yankees"]',
        outcomePrices: '["0.42","0.58"]',
        clobTokenIds: '["tok-bos","tok-nyy"]'
      }
    ]
  };
  const mlbResult = await fetchOdds(
    { ...mlb },
    {
      fetchRequest: async (url, params) => {
        mlbRequests.push({ url, params });
        if (String(url).includes('gamma-api.polymarket.com')) {
          return { data: [mlbGammaEvent], headers: {} };
        }
        if (url.includes('/events')) {
          return { data: [{ id: 'mlb-1', sport_key: 'baseball_mlb', commence_time: commenceTime }], headers: {} };
        }
        return { data: [mlbUsGame], headers: {} };
      },
      writeFile: (_filePath, contents) => mlbWrites.push(contents)
    }
  );
  assert.equal(mlbResult.error, undefined);
  const mlbUsOdds = mlbRequests.find(item => (
    String(item.url).includes('/odds/') && item.params.regions === 'us'
  ));
  const mlbGamma = mlbRequests.find(item => String(item.url).includes('gamma-api.polymarket.com'));
  assert.ok(mlbUsOdds, 'MLB US odds request should use regions=us');
  assert.equal(Object.hasOwn(mlbUsOdds.params, 'bookmakers'), false);
  assert.equal(mlbUsOdds.params.eventIds, 'mlb-1');
  assert.ok(mlbGamma, 'MLB Polymarket should come from Gamma, not Odds API');
  assert.equal(mlbGamma.params.series_id, '3');
  assert.equal(Object.hasOwn(mlbGamma.params, 'bookmakers'), false);
  assert.equal(mlbResult.debug.mlbDirectFallbackUsed, false);
  assert.equal(JSON.parse(mlbWrites[0])[0].bookmakers[1].key, 'polymarket');
}

async function testNativeHttpClient() {
  const requestUrl = buildApiRequestUrl('https://example.test/odds', {
    markets: 'h2h,spreads',
    regions: 'us',
    omitted: null
  });
  assert.equal(requestUrl.searchParams.get('markets'), 'h2h,spreads');
  assert.equal(requestUrl.searchParams.get('regions'), 'us');
  assert.equal(requestUrl.searchParams.has('omitted'), false);

  const response = await fetchJson('https://example.test/odds', { regions: 'us' }, {
    fetchImpl: async url => {
      assert.equal(url.searchParams.get('regions'), 'us');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify([{ id: 'game-1' }]),
        headers: { entries: () => [['x-requests-remaining', '42']] }
      };
    },
    timeoutMs: 1000
  });
  assert.deepEqual(response.data, [{ id: 'game-1' }]);
  assert.equal(response.headers['x-requests-remaining'], '42');

  await assert.rejects(
    fetchJson('https://example.test/odds', {}, {
      fetchImpl: async () => ({
        ok: false,
        status: 503,
        text: async () => JSON.stringify({ message: 'unavailable' }),
        headers: { entries: () => [] }
      }),
      timeoutMs: 1000
    }),
    error => error.response?.status === 503
      && error.response?.data?.message === 'unavailable'
  );

  await assert.rejects(
    fetchJson('https://example.test/odds', {}, {
      fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        });
      }),
      timeoutMs: 10
    }),
    error => error.code === 'ETIMEDOUT'
  );
}

function testCompactCoreOddsAndAtomicWrite() {
  const normalized = [{
    id: 'nba-event', sport_key: 'basketball_nba_preseason', sport_title: 'NBA Preseason',
    commence_time: '2026-10-03T23:00:00Z', home_team: 'Home', away_team: 'Away',
    bookmakers: [{ key: 'sportsbook', title: 'Sportsbook', sid: 'book-id', last_update: nowIso,
      markets: [{ key: 'totals', sid: 'market-id', last_update: nowIso,
        outcomes: [{ name: 'Over', description: 'Full game', price: -110, point: 210.5, sid: 'selection-id' }]
      }]
    }]
  }];
  assert.deepEqual(JSON.parse(serializeCoreOdds(normalized)), normalized);
  assert.throws(() => serializeCoreOdds([{ id: '🙂'.repeat(600) }]), /Invalid core odds field/);
  assert.throws(() => serializeCoreOdds([{ bookmakers: Array(129).fill({}) }]), /Invalid core odds collection/);
  assert.throws(() => serializeCoreOdds(Array(4097).fill({})), /event collection/);
  assert.throws(() => serializeCoreOdds([{ bookmakers: [null] }]), /Invalid core odds object/);
  assert.throws(() => serializeCoreOdds([{ bookmakers: [{ markets: [{ outcomes: ['bad'] }] }] }]), /Invalid core odds object/);
  assert.throws(() => serializeCoreOdds([{ bookmakers: [{ markets: [{ outcomes: [{ price: NaN }] }] }] }]), /Invalid core odds field/);
  assert.throws(() => assertExpectedSportKey({ message: 'maintenance' }, nba.sportKey), /expected an array/);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'odds-atomic-test-'));
  const output = path.join(directory, 'nba.json');
  try {
    fs.writeFileSync(output, 'last-good');
    for (const failedOperation of ['writeFileSync', 'renameSync']) {
      const temporaryPaths = [];
      const trackedFileSystem = { ...fs, writeFileSync: (...args) => {
        temporaryPaths.push(args[0]);
        return fs.writeFileSync(...args);
      } };
      assert.throws(() => writeFileAtomically(output, 'replacement', {
        ...trackedFileSystem,
        [failedOperation]: (...args) => {
          if (failedOperation === 'writeFileSync') trackedFileSystem.writeFileSync(args[0], 'partial');
          throw new Error('synthetic disk failure');
        }
      }), /synthetic disk failure/);
      assert.equal(fs.readFileSync(output, 'utf8'), 'last-good');
      assert.deepEqual(fs.readdirSync(directory), ['nba.json']);
      assert.equal(temporaryPaths.length, 1);
      assert.equal(path.dirname(temporaryPaths[0]), path.dirname(directory));
      assert.equal(fs.existsSync(temporaryPaths[0]), false, 'Parent-level temporary core document must be cleaned');
    }
    writeFileAtomically(output, 'replacement');
    assert.equal(fs.readFileSync(output, 'utf8'), 'replacement');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

testCompactCoreOddsAndAtomicWrite();

async function testPreseasonOnlyCatalog() {
  for (const base of [nba, nfl]) {
    const catalog = parseAvailableSportKeys([
      { key: base.preseasonSportKey, active: true },
      { key: base.sportKey, active: false }
    ]);
    const planned = resolveSeasonFeeds(base, catalog, new Date('2026-10-03T00:00:00Z'));
    assert.equal(planned.includeRegularSeason, false);
    assert.equal(planned.includePreseason, true);
    assert.equal(estimateCredits(planned), 3);
    const requests = [], writes = [];
    const result = await fetchOdds(planned, {
      fetchRequest: async url => {
        requests.push(url);
        if (!url.includes(base.preseasonSportKey)) throw new Error('Inactive regular feed must not be requested');
        return { data: [{ id: 'preseason', sport_key: base.preseasonSportKey }], headers: {} };
      },
      writeFile: (...args) => writes.push(args)
    });
    assert.equal(result.error, undefined);
    assert.equal(requests.filter(url => url.includes('/v4/sports/')).length, 1);
    assert.equal(result.regularSeasonGameCount, 0);
    assert.equal(result.preseasonGameCount, 1);
    assert.equal(JSON.parse(writes[0][1])[0].sport_key, base.preseasonSportKey);
    const both = resolveSeasonFeeds(base, new Set([base.sportKey, base.preseasonSportKey]));
    assert.equal(both.includeRegularSeason, true);
    assert.equal(estimateCredits(both), 6);
  }
  const unknown = resolveSeasonFeeds(nba, null, new Date('2026-10-03T00:00:00Z'));
  assert.equal(unknown.includeRegularSeason, true);
  assert.equal(unknown.includePreseason, false);
}

async function testSeasonFeedFailures() {
  for (const config of [{ ...nba, includePreseason: true }, { ...nfl, includePreseason: true }]) {
    for (const badFeed of ['regular', 'preseason']) {
      for (const badData of [{ message: 'not an event array' }, [{ id: 'foreign', sport_key: 'icehockey_nhl' }]]) {
        const writes = [];
        const result = await fetchOdds(config, {
          fetchRequest: async url => {
            const preseason = url.includes(config.preseasonSportKey);
            const bad = preseason === (badFeed === 'preseason');
            return { data: bad ? badData : [{ id: 'valid',
              sport_key: preseason ? config.preseasonSportKey : config.sportKey }], headers: {} };
          },
          writeFile: (...args) => writes.push(args)
        });
        assert.ok(result.error, `${config.sport} must fail closed on malformed ${badFeed}`);
        assert.equal(writes.length, 0);
        const summary = buildSummarySport(config, result, {
          gameCount: 2, lastFetched: previous.lastFetched,
          regularSeasonGameCount: 1, preseasonGameCount: 1
        }, nowIso);
        assert.equal(summary.lastFetched, previous.lastFetched);
        assert.equal(summary.lastAttemptStatus, 'failed');
        assert.equal(summary.preseasonGameCount, 1);
      }
    }
  }

  const config = { ...nfl, includePreseason: true };
  let preseasonSettled = false;
  const failedFeed = await fetchOdds(config, {
    fetchRequest: async url => {
      if (!url.includes(config.preseasonSportKey)) throw new Error('Regular season failed');
      await new Promise(resolve => setImmediate(resolve));
      preseasonSettled = true;
      return { data: [], headers: { 'x-requests-remaining': '20' } };
    },
    writeFile: () => { throw new Error('A partially fetched season must not be written'); }
  });
  assert.equal(failedFeed.error.message, 'Regular season failed');
  assert.equal(preseasonSettled, true);

  const reverseFeedOrder = await fetchOdds(config, {
    fetchRequest: async url => {
      const preseason = url.includes(config.preseasonSportKey);
      if (!preseason) await new Promise(resolve => setImmediate(resolve));
      return { data: [], headers: { 'x-requests-remaining': preseason ? '22' : '19' } };
    },
    writeFile: () => {}
  });
  assert.equal(reverseFeedOrder.quota.remaining, 19);
}

async function testNewLeaguePublication() {
  for (const config of [nhl, { ...nba, includePreseason: true }]) {
    const requests = [];
    const writes = [];
    const result = await fetchOdds(config, {
      fetchRequest: async (url, params) => {
        requests.push({ url, params });
        const key = url.includes('nba_preseason') ? 'basketball_nba_preseason' : config.sportKey;
        return { data: [{ id: key, sport_key: key, commence_time: '2026-10-10T00:00:00Z',
          home_team: 'Home', away_team: 'Away', raw: { opaque: 'dump' }, bookmakers: [] }], headers: {} };
      },
      writeFile: (filePath, contents) => writes.push({ filePath, contents })
    });
    assert.equal(result.error, undefined);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].filePath, `odds/${config.fileName}.json`);
    assert.equal(writes[0].contents.includes('opaque'), false);
    assert.equal(result.gameCount, config.includePreseason ? 2 : 1);
    assert.equal(
      requests.filter(item => !String(item.url).includes('gamma')).every(item => item.params.regions === 'us'),
      true
    );
    const gammaRequest = requests.find(item => String(item.url).includes('gamma'));
    assert.equal(gammaRequest.params.series_id, GAMMA_SERIES_BY_SPORT_KEY[config.sportKey]);
    const failedWrites = [];
    const failure = await fetchOdds(config, {
      fetchRequest: async () => { throw new Error('unavailable'); },
      writeFile: (...value) => failedWrites.push(value)
    });
    assert.equal(failedWrites.length, 0);
    assert.equal(failure.error.message, 'unavailable');
  }
}

async function testNcaabAndUclPublication() {
  const ncaabGame = {
    id: 'ncaab-1',
    sport_key: 'basketball_ncaab',
    sport_title: 'NCAAB',
    commence_time: '2026-11-01T14:30:00Z',
    home_team: 'Villanova Wildcats',
    away_team: 'Notre Dame Fighting Irish',
    bookmakers: [{
      key: 'draftkings',
      title: 'DraftKings',
      last_update: nowIso,
      markets: [
        {
          key: 'h2h',
          last_update: nowIso,
          outcomes: [
            { name: 'Villanova Wildcats', price: -145 },
            { name: 'Notre Dame Fighting Irish', price: 125 }
          ]
        },
        {
          key: 'spreads',
          last_update: nowIso,
          outcomes: [
            { name: 'Villanova Wildcats', price: -110, point: -3.5 },
            { name: 'Notre Dame Fighting Irish', price: -110, point: 3.5 }
          ]
        },
        {
          key: 'totals',
          last_update: nowIso,
          outcomes: [
            { name: 'Over', price: -105, point: 144.5 },
            { name: 'Under', price: -115, point: 144.5 }
          ]
        }
      ]
    }]
  };
  const uclGame = {
    id: 'ucl-1',
    sport_key: 'soccer_uefa_champs_league',
    sport_title: 'UEFA Champions League',
    commence_time: '2026-11-04T20:00:00Z',
    home_team: 'Arsenal',
    away_team: 'Bayern Munich',
    bookmakers: [{
      key: 'fanduel',
      title: 'FanDuel',
      last_update: nowIso,
      markets: [
        {
          key: 'h2h',
          last_update: nowIso,
          outcomes: [
            { name: 'Arsenal', price: 180 },
            { name: 'Bayern Munich', price: 155 },
            { name: 'Draw', price: 240 }
          ]
        },
        {
          key: 'totals',
          last_update: nowIso,
          outcomes: [
            { name: 'Over', price: -120, point: 2.5 },
            { name: 'Under', price: 100, point: 2.5 }
          ]
        }
      ]
    }]
  };
  const blockedMarkets = ['spreads', 'to_qualify', 'outrights', 'h2h_3_way', 'draw_no_bet'];

  for (const [config, game] of [[ncaab, ncaabGame], [ucl, uclGame]]) {
    const requests = [];
    const writes = [];
    const result = await fetchOdds(config, {
      fetchRequest: async (url, params) => {
        requests.push({ url, params });
        if (String(url).includes('gamma-api.polymarket.com')) return { data: [], headers: {} };
        return { data: [game], headers: {} };
      },
      writeFile: (filePath, contents) => writes.push({ filePath, contents })
    });
    assert.equal(result.error, undefined);
    const oddsRequest = requests.find(item => String(item.url).includes('/odds/'));
    const gammaRequest = requests.find(item => String(item.url).includes('gamma-api.polymarket.com'));
    assert.ok(oddsRequest);
    assert.equal(gammaRequest.params.series_id, GAMMA_SERIES_BY_SPORT_KEY[config.sportKey]);
    assert.equal(
      oddsRequest.url,
      `https://api.the-odds-api.com/v4/sports/${config.sportKey}/odds/`
    );
    assert.equal(oddsRequest.params.markets, config.markets);
    assert.equal(oddsRequest.params.regions, 'us');
    assert.equal(oddsRequest.url.includes('preseason'), false);
    assert.equal(oddsRequest.url.includes('championship'), false);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].filePath, `odds/${config.fileName}.json`);
    const published = JSON.parse(writes[0].contents);
    assert.equal(published.length, 1);
    assert.equal(published[0].sport_key, config.sportKey);
    assert.equal(published[0].id, game.id);
    assert.deepEqual(
      published[0].bookmakers[0].markets.map(market => market.key),
      config.markets.split(',')
    );
    published[0].bookmakers[0].markets.forEach(market => {
      market.outcomes.forEach(outcome => {
        assert.equal(Number.isFinite(outcome.price), true);
      });
    });
    if (config.fileName === 'ucl') {
      const moneyline = published[0].bookmakers[0].markets.find(market => market.key === 'h2h');
      assert.deepEqual(moneyline.outcomes.map(outcome => outcome.name), [
        'Arsenal',
        'Bayern Munich',
        'Draw'
      ]);
      blockedMarkets.forEach(market => {
        assert.equal(oddsRequest.params.markets.split(',').includes(market), false);
      });
    }
    if (config.fileName === 'ncaab') {
      const moneyline = published[0].bookmakers[0].markets.find(market => market.key === 'h2h');
      assert.deepEqual(moneyline.outcomes.map(outcome => outcome.name), [
        'Villanova Wildcats',
        'Notre Dame Fighting Irish'
      ]);
      assert.equal(moneyline.outcomes.some(outcome => outcome.name === 'Draw'), false);
      const spread = published[0].bookmakers[0].markets.find(market => market.key === 'spreads');
      assert.equal(spread.outcomes[0].point, -3.5);
    }
  }

  for (const [config, foreignKey] of [
    [ncaab, 'basketball_wncaab'],
    [ncaab, 'basketball_ncaab_championship_winner'],
    [ucl, 'soccer_uefa_champs_league_women'],
    [ucl, 'soccer_uefa_europa_league']
  ]) {
    const writes = [];
    const result = await fetchOdds(config, {
      fetchRequest: async () => ({
        data: [{ id: 'foreign', sport_key: foreignKey, home_team: 'Home', away_team: 'Away' }],
        headers: {}
      }),
      writeFile: (...value) => writes.push(value)
    });
    assert.ok(result.error, `${config.fileName} must fail closed on ${foreignKey}`);
    assert.match(result.error.message, new RegExp(foreignKey));
    assert.equal(writes.length, 0);
  }

  const incidentRows = [retractedSourceEvent, laterEvent].map(game => ({
    ...game,
    sport_title: 'NCAAB',
    bookmakers: ncaabGame.bookmakers
  }));
  const retractionWrites = [];
  const retractionResult = await fetchOdds(ncaab, {
    fetchRequest: async url => String(url).includes('gamma-api.polymarket.com')
      ? { data: [], headers: {} }
      : { data: [...incidentRows, ncaabGame], headers: {} },
    writeFile: (filePath, contents) => retractionWrites.push({ filePath, contents })
  });
  assert.equal(retractionResult.error, undefined);
  assert.equal(retractionWrites.length, 1);
  assert.equal(retractionWrites[0].filePath, 'odds/ncaab.json');
  assert.deepEqual(new Set(JSON.parse(retractionWrites[0].contents).map(game => game.id)),
    new Set([ncaabGame.id, historicalObservation.eventId]),
    'Only active retractions are removed; historical evidence must not suppress a live event.');

  const reusedIdentityWrites = [];
  const reusedIdentityResult = await fetchOdds(ncaab, {
    fetchRequest: async () => ({
      data: [{ ...incidentRows[0], commence_time: '2026-11-14T20:00:00Z' }],
      headers: {}
    }),
    writeFile: (...value) => reusedIdentityWrites.push(value)
  });
  assert.match(reusedIdentityResult.error.message, /reused source event identity/i);
  assert.equal(
    reusedIdentityWrites.length,
    0,
    'A reused provider ID with a changed timestamp must preserve the prior published artifact.'
  );
}

Promise.all([testFetchCompletionTimestamps(), testNflPublication(), testNativeHttpClient(), testPolymarketFetchAndMerge(), testNewLeaguePublication(), testSeasonFeedFailures(), testPreseasonOnlyCatalog(), testNcaabAndUclPublication()])
  .then(() => console.log('odds-fetcher fetch and receipt tests passed'))
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
