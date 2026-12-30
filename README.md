# Odds Fetcher

[![GitHub Actions](https://github.com/kevbowl/odds-fetcher/workflows/Fetch%20Odds%20Cron/badge.svg)](https://github.com/kevbowl/odds-fetcher/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

Current US sportsbook lines from [The Odds API](https://the-odds-api.com/) with Polymarket prices from [Gamma](https://docs.polymarket.com/) merged onto the same games. One public JSON file per league; Git history is the snapshot archive.

## Get the data

```text
https://raw.githubusercontent.com/kevbowl/odds-fetcher/main/odds/<file>.json
```

`file` is `worldcup`, `epl`, `laliga`, `ucl`, `nfl`, `ncaaf`, `wnba`, `nhl`, `nba`, `ncaab`, `mlb`, `kbo`, or `summary`.

```bash
curl -s https://raw.githubusercontent.com/kevbowl/odds-fetcher/main/odds/nfl.json
curl -s https://raw.githubusercontent.com/kevbowl/odds-fetcher/main/odds/summary.json
```

Each league file is an [Odds API v4](https://the-odds-api.com/liveapi/guides/v4/) event array. Timestamps are ISO 8601 UTC. In-season collection targets five minutes outside the final two hours and one UTC minute slot per league during pregame windows. This requires the minute dispatch described below. Use the league's `lastFetched` in `odds/summary.json` to assess collection freshness and its individual `last_update` fields to assess quote age. Git records changes to tracked file contents.

## Example payloads

Live files include every US-region sportsbook. The excerpts below keep one US book plus Polymarket so the join is obvious. Prices move; copy structure, not these numbers.

**NFL** (`h2h`, spreads, totals). Polymarket outcome `sid` is the CLOB token; book `sid` is the Gamma event id.

```json
{
  "id": "0283a29e1b38ef78b29b904fd56a16dd",
  "sport_key": "americanfootball_nfl",
  "sport_title": "NFL",
  "commence_time": "2026-09-20T17:00:00Z",
  "home_team": "Chicago Bears",
  "away_team": "Minnesota Vikings",
  "bookmakers": [
    {
      "key": "draftkings",
      "title": "DraftKings",
      "last_update": "2026-09-19T09:52:59Z",
      "markets": [
        {
          "key": "h2h",
          "outcomes": [
            {"name": "Chicago Bears", "price": -205},
            {"name": "Minnesota Vikings", "price": 170}
          ]
        },
        {
          "key": "spreads",
          "outcomes": [
            {"name": "Chicago Bears", "price": -110, "point": -4.5},
            {"name": "Minnesota Vikings", "price": -110, "point": 4.5}
          ]
        },
        {
          "key": "totals",
          "outcomes": [
            {"name": "Over", "price": -110, "point": 48.5},
            {"name": "Under", "price": -110, "point": 48.5}
          ]
        }
      ]
    },
    {
      "key": "polymarket",
      "title": "Polymarket",
      "last_update": "2026-09-19T09:55:24Z",
      "sid": "827181",
      "markets": [
        {
          "key": "h2h",
          "last_update": "2026-09-19T09:55:24Z",
          "outcomes": [
            {"name": "Minnesota Vikings", "price": 199, "sid": "14179870506260397153360889305482131481742900211448738393022157488041699646758"},
            {"name": "Chicago Bears", "price": -199, "sid": "87419678683693163900726344026250582268274683976262936197752440741634418461512"}
          ]
        },
        {
          "key": "spreads",
          "last_update": "2026-09-19T09:55:24Z",
          "outcomes": [
            {"name": "Chicago Bears", "price": 102, "sid": "5336290554606110173497389487867652338741637743197066362266388025938735836464", "point": -4.5},
            {"name": "Minnesota Vikings", "price": -102, "sid": "64681445124749753063425190177509719812527301014672174782673511576640338135021", "point": 4.5}
          ]
        },
        {
          "key": "totals",
          "last_update": "2026-09-19T09:55:24Z",
          "outcomes": [
            {"name": "Over", "price": -106, "sid": "76363249597109605412887381146535562542163672373714852310023988938354295936970", "point": 47.5},
            {"name": "Under", "price": 106, "sid": "42795583281594762287054165249968120202790415790036742373415970962917593606241", "point": 47.5}
          ]
        }
      ]
    }
  ]
}
```

**Premier League** (three-way `h2h` with `Draw`). Soccer files do not include spreads.

```json
{
  "id": "d02ff636f652d5b5bb65f6b24330c4fe",
  "sport_key": "soccer_epl",
  "sport_title": "EPL",
  "commence_time": "2026-09-19T11:30:00Z",
  "home_team": "Tottenham Hotspur",
  "away_team": "Aston Villa",
  "bookmakers": [
    {
      "key": "fanduel",
      "title": "FanDuel",
      "last_update": "2026-09-19T09:55:03Z",
      "markets": [
        {
          "key": "h2h",
          "outcomes": [
            {"name": "Aston Villa", "price": 300},
            {"name": "Tottenham Hotspur", "price": -110},
            {"name": "Draw", "price": 260}
          ]
        }
      ]
    },
    {
      "key": "polymarket",
      "title": "Polymarket",
      "last_update": "2026-09-19T09:55:24Z",
      "sid": "973629",
      "markets": [
        {
          "key": "h2h",
          "last_update": "2026-09-19T09:55:24Z",
          "outcomes": [
            {"name": "Tottenham Hotspur", "price": -102, "sid": "110224733210041131679014459885672088479785652252594597634309518568227972935874"},
            {"name": "Draw", "price": 277, "sid": "112472234277593329441809935457825874883960516422397922796962048352846886451118"},
            {"name": "Aston Villa", "price": 308, "sid": "27524852841755679662782494694835026990013491277928016488550923195502712855061"}
          ]
        }
      ]
    }
  ]
}
```

A game with no Gamma match has US books only: no `"key": "polymarket"` entry.

La Liga uses the same three-way `h2h` plus totals shape as EPL, with its own
`soccer_spain_la_liga` source key and `laliga.json` artifact. Its Polymarket
series is `10193`, separate from EPL.

Men's Champions League (`odds/ucl.json`) uses that same three-way `h2h` plus totals shape. `h2h` is the 90-minute market and keeps `Draw`. Totals are 90 minutes plus stoppage. NCAAB (`odds/ncaab.json`) uses the two-way `h2h`, spreads, and totals shape. Their Polymarket series are `10204` and `10470`.

## How a snapshot is built

```text
                          +------------------+
                          | cron-job.org     |
                          | POST every 1 min |
                          +--------+---------+
                                   |
                                   v
                          +------------------+
                          | GitHub Actions   |
                          | checkout main    |
                          +--------+---------+
                                   |
                                   v
                          +------------------+
                          | fetch-odds.js    |
                          | /sports quota    |
                          +--------+---------+
                                   |
                    +-----yes------+------no------+
                    |                             |
                    v                             v
           +------------------+          +------------------+
           | Odds API /odds   |          | Keep odds files  |
           | regions=us paid  |          | Mark quota skip  |
           +--------+---------+          +--------+---------+
                    |                             |
                    v                             |
           +------------------+                   |
           | Gamma /events    |                   |
           | free, no key     |                   |
           +--------+---------+                   |
                    |                             |
                    v                             |
           +------------------+                   |
           | Match + upsert   |                   |
           | key: polymarket  |                   |
           +--------+---------+                   |
                    |                             |
                    v                             |
           +------------------+                   |
           | odds/*.json      |                   |
           | commit on change |                   |
           +--------+---------+                   |
                    |                             |
                    +--------------+--------------+
                                   |
                                   v
                          +------------------+
                          | GitHub           |
                          | JSON + history   |
                          +------------------+
```

The Odds API US response is the skeleton: event ids, teams, kickoff, and sportsbook books. Gamma is read afterward and merged onto those games. A skipped or unchanged league retains its previous odds file. The summary records quota skips and season coverage changes independently.

## Coverage

| League | Sport key | Active window (UTC) | Collection | Output |
|---|---|---|---|---|
| FIFA World Cup | `soccer_fifa_world_cup` | 7 Jun 2026 00:00 until 20 Jul 2026 00:00 | All available events | `odds/worldcup.json` |
| Premier League | `soccer_epl` | Aug–May | All available events | `odds/epl.json` |
| La Liga | `soccer_spain_la_liga` | Aug–May | All available events | `odds/laliga.json` |
| Champions League | `soccer_uefa_champs_league` | 1 Aug through 6 Jun UTC | All available events | `odds/ucl.json` |
| NFL | `americanfootball_nfl` + `americanfootball_nfl_preseason` | Aug–Feb | Regular season plus provider-listed preseason | `odds/nfl.json` |
| NCAA Football | `americanfootball_ncaaf` | Aug–Jan | All available events | `odds/ncaaf.json` |
| WNBA | `basketball_wnba` | May–Oct | All available events | `odds/wnba.json` |
| NHL | `icehockey_nhl` | Sep–Jun | All available events | `odds/nhl.json` |
| NBA | `basketball_nba` + `basketball_nba_preseason` | Sep–Jun | Regular season plus provider-listed preseason | `odds/nba.json` |
| NCAAB | `basketball_ncaab` | 31 Oct through 7 Apr UTC | All available events | `odds/ncaab.json` |
| MLB | `baseball_mlb` | Mar–Oct | Current and next New York–local slate | `odds/mlb.json` |
| KBO | `baseball_kbo` | Mar–Nov | Current and next Korea–local slate | `odds/kbo.json` |

Season months are UTC. World Cup uses a closed-open UTC window.

**Markets**

- **Standard** (`h2h,spreads,totals`): NFL, NCAA Football, NCAAB, WNBA, NHL, NBA, MLB, KBO. NCAAB `h2h` is two-way.
- **Soccer** (`h2h,totals`): World Cup, Premier League, La Liga, and men's Champions League. Soccer `h2h` is three-way and includes `Draw`. Each league is written to its own file; every event retains its league-specific `sport_key`.

**NFL.** Regular-season and preseason feeds are combined, de-duplicated by event id, and sorted by `commence_time` then id. Each game keeps its provider `sport_key`. The free `/sports` response decides whether preseason is polled; if that check fails, polling is limited to 1 Aug through 9 Sep UTC. Every required US response must be an array with the exact requested `sport_key` before `odds/nfl.json` is replaced. Polymarket is merged after that publish gate and cannot block it.

**NHL and NBA.** Separate league files span the northern winter and postseason. The [official NBA key dates](https://gleague.nba.com/key-dates) list 3–16 October 2026 preseason and a 20 October regular-season start (checked 3 October 2026); these dates do not prove provider market availability. NBA preseason uses the same atomic two-feed publication owner as NFL, but is requested only when the free provider catalog explicitly lists it. The [free `/sports` catalog](https://the-odds-api.com/liveapi/guides/v4/#get-sports) lists current offerings: when it explicitly lists preseason and omits regular season, only preseason is required and the estimate is 3 credits. When both are listed, both are required (6 credits). The collector does not assume an inactive regular `/odds` response will be empty rather than an error. Both feeds retain their original event `sport_key`; an unavailable or malformed required feed preserves the last good `nba.json`. Files are written through a temporary core document outside the staged `odds/` directory and atomic rename, so a disk-write failure also preserves the prior complete document. NHL does not guess a separate preseason key. NHL `h2h` must be interpreted by the consumer using sportsbook settlement rules: regulation three-way and full-game two-way prices are not interchangeable. Polymarket uses the NBA series `10345` and the NHL series `10346`.

**NCAAB.** Men's Division I only. One file, `odds/ncaab.json`, and one sport key, `basketball_ncaab`. `h2h` is two-way. Spreads and totals are the full game, including overtime. The file does not include a preseason key or a championship-futures key. Women's college basketball (`basketball_wncaab`) is a different competition and is not collected. The fetch window is 31 October through 7 April UTC. Opening night is 1 November, and that game is listed on 31 October. That includes 6 April UTC, when the 5 April US championship is played, and it stops before 8 April. Polymarket uses the college-basketball game series `10470`, not March Madness.

**UCL.** Men's Champions League only. One file, `odds/ucl.json`, and one sport key, `soccer_uefa_champs_league`. `h2h` is the 90-minute three-way market and keeps `Draw`. Totals are 90 minutes plus stoppage. The request is `h2h,totals`. Spreads are not requested. Extra time, penalties, and "to advance" are not substituted for `h2h`. The women's competition (`soccer_uefa_champs_league_women`) is not collected. The fetch window is 1 August through 6 June UTC, so the 5 June final is still fetched on 6 June and 7 June is not. It is in season in October, so the first `main` run writes `odds/ucl.json`. `odds/ncaab.json` is written from 31 October, the day before opening night. A missing file is not replaced by another league's file. Polymarket uses series `10204`. Odds API requests stay `regions=us`.

**MLB and KBO.** Windows are league-local (`America/New_York`, `Asia/Seoul`). The fetcher uses the free `/events` list, then odds by event id. A direct windowed `/odds` call runs only when `/events` is empty or at least one listed event is missing from the event-id response. Results are de-duplicated by event id and keep the same object shape as the other leagues.

## Polymarket

Polymarket is not a second tape and is not stored under `odds/polymarket/`. It is the `"key": "polymarket"` book on the same Odds API game objects. Odds API requests stay `regions=us`.

Series ids are the Gamma `/sports` game feeds checked on 31 October 2026. A league is merged only from that row. These series are real and are not used: March Madness `39`, women's college basketball `10471`, and UEFA Women's Champions League `11240`.

| League | Gamma series | Merged |
|---|---:|---|
| World Cup | 11433 | yes |
| Premier League | 10188 | yes |
| La Liga | 10193 | yes |
| Men's Champions League | 10204 | yes |
| NFL, including preseason | 12185 | yes |
| NCAA Football | 12756 | yes |
| WNBA | 10105 | yes |
| NHL | 10346 | yes |
| NBA | 10345 | yes |
| NCAAB men's games | 10470 | yes |
| MLB | 3 | yes |
| KBO | 10370 | yes |
| Women's college basketball | 10471 | no |
| UEFA Women's Champions League | 11240 | no |
| March Madness | 39 | no |

After the US sportsbook request succeeds, the fetcher pages Gamma `/events` for that league (no API key, no Odds API credits). A Gamma event is attached only when all of the following hold:

1. It is a primary game market (props are ignored).
2. Both Gamma teams match the Odds API home and away names.
3. Gamma start time is within six hours of `commence_time`.
4. Exactly one Gamma event wins that match.

Soccer `totals` often live on the primary slug's `-more-markets` sibling. Those `totals` are merged onto the same game. Spreads on that sibling are merged only when the league requests spreads, so men's Champions League does not pick up the handicap. Half, corners, exact score, and to-advance events use other slugs and are ignored.

On a hit, Polymarket is upserted onto that game. Outcome names use the Odds API home/away labels (and soccer `Draw`). Gamma probabilities are converted to American odds. Outcome `sid` is the Polymarket CLOB token for that selection; book `sid` is the Gamma event id.

On a miss, an ambiguous match, or a Gamma failure, the US books still publish and any previous `polymarket` book on that game is removed so the snapshot does not carry stale prediction-market prices. Gamma-only events never appear.

## Scheduling and quota

One external job dispatches once a minute. The existing serialized workflow and `planDispatch` own all 12 league schedules. The baseline uses five-minute UTC slots with a 2½-minute jitter guard. A verified upcoming event inside (now, now + 120 minutes] makes the league eligible once per UTC minute. The evidence must be from a matching digest and successful observation within ten minutes, with a valid occurrence in the correct sport. Overlapping games share one league collection. All paths still publish the complete league, including later games. Seasonal, preseason, baseball window and retraction rules remain in force.

The last published attempt suppresses repeats within a UTC minute, including a failed attempt. A force request still honors that limit, season and quota. A lost run that never publishes a receipt cannot suppress a subsequent dispatch. The interval is a slot target. Queueing and provider delays can leave gaps or put two observations less than 60 seconds apart. Never synthesize a skipped observation.

Baseline collections have priority within a dispatch. Missing or invalid quota now prevents paid collection. Each actual paid attempt consumes its own reservation, including retries and extra baseball batches. Additional requests require unallocated headroom above the provider reserve. A failed response cannot refund its allocation. Later concurrent headers cannot replenish this run's allowance. Failed and skipped collections never refresh a successful generation.

### Credits

The Odds API bills **1 credit per market, per region, per paid `/odds` request**. This project uses `regions=us` and does not set `bookmakers=`. `/sports` and baseball `/events` are free. Gamma does not use Odds API credits. This job never calls the historical Odds API.

Before any paid request, the fetcher reads quota headers from `/sports` and reserves the following for each due league:

| Fetch profile | Leagues | Markets | Paid `/odds` calls | Reserved credits |
|---|---|---:|---:|---:|
| Soccer | World Cup, Premier League, La Liga, UCL | 2 | 1 | 2 |
| Standard | NFL regular season, NCAA Football, NCAAB, WNBA, NHL, NBA regular season | 3 | 1 | 3 |
| Preseason add-on | NFL or NBA, only while available | 3 | 1 | 3 |
| Windowed baseball | MLB, KBO | 3 | 1 typical (event-id batch); 2 in fallback | 6 |

Baseball event ids are batched 50 per request, so a very large slate can cost more than one paid call. The initial reservation covers two calls (6 credits). Extra batches and a fallback each require their own remaining allowance.

Default reserve is 20 credits (`ODDS_API_QUOTA_RESERVE_CREDITS`). Usage is recorded in `odds/summary.json` and in The Odds API dashboard.

NHL and NBA add up to 6 credits per run (1,728/day at five-minute cadence); a concurrently available NBA preseason feed adds another 3 per run (preseason-only remains 3 for NBA). NCAAB adds 3 credits on each run from 31 October through 7 April UTC. Men's UCL adds 2 on each run from 1 August through 6 June UTC, and it does not request spreads. These are planning estimates, not proof of adequate account quota. Activation must check provider account capacity and the existing reserve.

Previous seven-league example, September after NFL preseason: EPL 2 + NFL 3 + NCAAF 3 + WNBA 3 + MLB 3 + KBO 3 = **17 credits** on a clean run (about 4,896/day, 146,880/30 days at a five-minute cadence). Both baseball fallbacks raise that run to 23. A 100,000-credit month cannot hold every active league every five minutes.

For the expanded September/October set, a clean run is 23 credits; reserving both baseball fallbacks requires 29 spendable credits (remaining ≥ 49 with the default reserve). When NBA regular season and preseason are both provider-listed, the second feed raises these to 26 typical and 32 reserved (remaining ≥ 52). At a five-minute cadence, 23 credits/run is 6,624/day or 198,720 per 30 days. These estimates follow [The Odds API’s market × region cost model](https://the-odds-api.com/liveapi/guides/v4/#usage-quota-costs-1); empty responses, batching, fallbacks, and retry outcomes can change actual charged usage. Quota checks and the provider account remain the authority for paid collection.

After collection requests settle, a single free `/sports` check refreshes the summary's `quota.remaining` and `quota.used`. If that check is unavailable, the summary uses the latest observed Odds API quota headers, including responses from failed collection attempts. `lastRequestCost` retains the last reported cost before the closing check. Runs skipped entirely for quota use the initial `/sports` reading.

## Data model

League files are compact core-odds arrays in the Odds API v4 shape. The shared publication serializer allowlists event identity, teams, start time, book/market identity, quote timestamps, selection, price, point and source token ids. Unknown provider fields and nested dumps are discarded; supported scalar fields are bounded to 2 KiB UTF-8, each published file to 8 MiB, and event/book/market/outcome collections to 4,096/128/32/128 entries. A bound violation fails that league publication and keeps its last good file. No historical or raw response archive is added. US books keep the core shape. When Gamma matches, `"key": "polymarket"` is one more bookmaker on the same game (see [Example payloads](#example-payloads)). Outcome names on that book use the Odds API home/away labels (and soccer `Draw`). Outcome `sid` is the Polymarket CLOB token; book `sid` is the Gamma event id.

For US sportsbooks, `last_update` preserves the timestamps supplied by the provider. Use the market's `last_update` when present, with the bookmaker's `last_update` as a fallback. Quotes in the same league snapshot may have different update times. Polymarket books and markets share a local observation timestamp after the league's Gamma pages are collected, at second precision for compatibility with Git snapshot clocks. Older snapshots used local merge times. Prices may have changed before these observations.

`odds/summary.json` is the freshness record. The example shows its per-league receipts.

```json
{
  "lastUpdated": "2026-09-19T09:55:26.450Z",
  "quota": {
    "remaining": 1234,
    "used": 567,
    "lastRequestCost": 3,
    "reserveCredits": 20
  },
  "status": "healthy",
  "sports": [
    {
      "sport": "NFL",
      "gameCount": 29,
      "regularSeasonGameCount": 29,
      "preseasonGameCount": 0,
      "fileName": "nfl.json",
      "lastFetched": "2026-09-19T09:55:25.820Z",
      "lastFetchStartedAt": "2026-09-19T09:55:21.767Z",
      "lastAttemptAt": "2026-09-19T09:55:25.820Z",
      "lastAttemptStatus": "success",
      "lastError": null
    }
  ]
}
```

- `lastFetched` records completion of the league's successful collection and local file write, including a US-only snapshot when Gamma fails.
- `lastFetchStartedAt` records the successful run's start for cadence gating. For a successful attempt, `lastAttemptAt` equals `lastFetched` and the league publication's `observedAtUtc`. A failed attempt records its run's start in `lastAttemptAt` and preserves the previous successful clocks and publication. A skipped league retains its previous receipt.
- `lastUpdated` records when the combined summary was prepared after collection. It can advance without a successful league fetch.

Older summaries used the run's start for `lastFetched` and `lastUpdated`. A league with a missing or null `lastFetchStartedAt` may still carry a legacy run-start `lastFetched`, which the scheduler uses until that league next fetches successfully.

`status` is `degraded` when a selected league attempt fails or a due league is skipped by the quota reserve, including when every due league is skipped. A failed or skipped attempt preserves the last successful timestamps and game count.

The `publication.leagues` manifest records the generation, exact source Git parent, and artifact SHA-256 for each available or empty league snapshot. The `kind` is `available` for a successful nonempty snapshot, `empty` for a successful zero-game snapshot, or `omitted` when a league is outside active coverage. An omitted league may retain an old file and stays omitted until its next successful collection. For new available and empty generations, `observedAtUtc` equals the league's `lastFetched`. A new omission uses the summary preparation time. Older publication entries used run-start observations, and retained generations preserve their original values.

## Snapshots

Git stores changed league files and their summary receipts. A league's receipt can advance even when its file contents are unchanged.

```bash
git log --oneline -- odds/nfl.json odds/summary.json
git show <commit>:odds/nfl.json
git show <commit>:odds/summary.json
git diff <older-commit> <newer-commit> -- odds/nfl.json
```

Read `summary.json` and the league file from the same commit. For analysis as of a cutoff, use the most recent snapshot actually available by that time, taking league coverage from the manifest where present. Check each quote's market or bookmaker timestamp against the cutoff and exclude later quotes. A missing or invalid timestamp leaves quote age unknown. Where strict point-in-time availability is required, record when each snapshot was obtained because local collection and Git commit times can precede GitHub publication. Prices can also change between snapshots.

Source-event corrections are recorded in [the retractions ledger](retractions/source-event-retractions.json), including withdrawals tied to specific historical commits and artifact hashes. For as-of replay, use corrections available by the cutoff. Later corrections can be applied in retrospective analysis.

## Configuration

`SPORTS` in `fetch-odds.js` is the source of truth for sport keys, windows, markets, regions, and intervals. Gamma needs no credential.

| Environment variable | Default | Purpose |
|---|---|---|
| `ODDS_API_KEY` | Required | The Odds API credential |
| `ODDS_API_TIMEOUT_MS` | `15000` | Per-request timeout; minimum 1,000 ms |
| `ODDS_API_QUOTA_RESERVE_CREDITS` | `20` | Credits kept in reserve |
| `FORCE_FETCH` | `false` | Bypass ordinary intervals, subject to minute, season and reserve checks |

## Setup

Node.js 18+.

```bash
git clone https://github.com/kevbowl/odds-fetcher.git
cd odds-fetcher
ODDS_API_KEY=your_key FORCE_FETCH=true npm start
```

### GitHub Actions

Store `ODDS_API_KEY` under **Settings → Secrets and variables → Actions**. [`.github/workflows/fetch-odds-cron.yml`](.github/workflows/fetch-odds-cron.yml) checks out `main`, runs tests, fetches, and validates staged odds against the manifest and exact checkout parent. It publishes only while that parent is still the tip of `main`. The collector uses only Node.js built-ins.

Manual runs: **Actions → Fetch Odds Cron → Run workflow**. They follow the same gating as external dispatches. There is no GitHub `schedule` trigger.

### Release and rollback

**Decision authority.** This shared source can affect consumer freshness, price selection, paid evaluations and pick supply. It cannot itself change probability, risk or staking policy. Confirm the existing provider balance, runner duration, GitHub capacity and downstream backlog before accelerating. Preserve the sole writer and exact-parent validation. The default five-minute dispatch remains viable during staging.

After a successful baseline publication, change the existing cron-job.org entry in place. Never add a second job. Verify dispatch spacing, workflow completion, unchanged generations outside the window, all game counts, successful receipts and payment headers. During a real pregame window verify multiple consecutive new generations in the affected leagues. Compare actual market clocks, snapshot cursor lag, service health and picks, passes and deferrals by league. A no-pick outcome is valid. Return to `*/5 * * * *` on missed base collections, quota pressure, publication gaps, repeated errors or ingestion or supply regressions. Revert code separately if needed. Never roll back the automated odds files.

For immediate notification use a GitHub repository push webhook on main. A receiver must authenticate the notification and independently verify the exact parent, new generation, receipt, digest and retraction inventory against main. A retained generation is not a new price. Workflow completion alone is insufficient. The Pascal Timing reader has no live recommendation authority.

### cron-job.org

| Setting | Value |
|---|---|
| Method | `POST` |
| URL | `https://api.github.com/repos/kevbowl/odds-fetcher/actions/workflows/fetch-odds-cron.yml/dispatches` |
| Target schedule after release | `* * * * *` |
| Time zone | `Asia/Singapore` |
| Body | `{"ref":"main"}` |
| Expected response | `204 No Content` |

```text
Accept: application/vnd.github+json
Authorization: Bearer <github_token>
Content-Type: application/json
X-GitHub-Api-Version: 2022-11-28
```

Use a fine-grained token with `actions:write` on this repository. Store it only in cron-job.org. `204` means GitHub accepted the dispatch, not that the fetch succeeded.

## Repository map

| Path | Role |
|---|---|
| `fetch-odds.js` | Gating, quota, Odds API, Gamma merge, writes |
| `fetch-odds.test.js` | Contract tests run on every workflow job |
| `.github/workflows/fetch-odds-cron.yml` | Checkout, fetch, commit |
| `odds/<league>.json` | Latest event array for one league |
| `odds/summary.json` | Freshness, quota, and per-league attempt health |

## Operations

- **Workflow:** [GitHub Actions](https://github.com/kevbowl/odds-fetcher/actions)
- **Freshness:** `lastFetched` and `gameCount` in `odds/summary.json`
- **Attempt health:** `lastAttemptAt`, `lastAttemptStatus`, `lastError`. A green workflow is not per-league proof.
- **NFL:** `regularSeasonGameCount` and `preseasonGameCount`; `gameCount` is the de-duplicated total
- **Baseball:** window, event count, fallback, and warning fields on the MLB/KBO summary entries
- **Quota:** summary quota object and The Odds API dashboard
- **Empty or omitted:** `publication.leagues[<file>].kind` identifies a successful empty snapshot (`empty`) or coverage withdrawn for a league (`omitted`). For successful collections, `lastFetched` and `gameCount` indicate the snapshot's age and game count.

## License

MIT
