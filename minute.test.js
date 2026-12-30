'use strict';
const assert = require('node:assert/strict');
const { SPORTS, planDispatch, selectSportsWithinQuota, requestBudget, fetchWithRetry } = require('./fetch-odds');
const { artifactDigest } = require('./publication-order');

const parent = 'a'.repeat(40);
const minute = 60_000;
const iso = ms => new Date(ms).toISOString();
const fixture = (sport, at, offsets, options = {}) => {
  const file = sport.fileName + '.json';
  const last = iso(at - (options.age ?? minute));
  const observedAtUtc = iso(Date.parse(last) + 500);
  const bytes = Buffer.from(JSON.stringify(offsets.map((offset, i) => ({
    id: 'example-' + i, sport_key: options.key || sport.sportKey, commence_time: iso(at + offset)
  }))));
  return {
    file, bytes,
    receipt: { lastFetchStartedAt: last, lastFetched: observedAtUtc, gameCount: offsets.length,
      lastAttemptStatus: 'success', ...options.receipt },
    entry: { generation: 3, kind: offsets.length ? 'available' : 'empty', sourceParent: parent,
      observedAtUtc, artifactSha256: artifactDigest(bytes), ...options.entry }
  };
};
function plan(sports, at, inputs, force = false) {
  const map = key => Object.fromEntries(inputs.map(x => [x.file, x[key]]));
  const summary = { publication: { version: 1, sourceParent: parent, leagues: map('entry') } };
  return planDispatch(sports, summary, map('receipt'), new Date(at), force, path => {
    const row = inputs.find(x => path === 'odds/' + x.file);
    assert.ok(row);
    return row.bytes;
  });
}
assert.equal(SPORTS.length, 12);
for (const sport of SPORTS) {
  const day = ({ worldcup: '06-20', mlb: '08-20', kbo: '08-20', wnba: '08-20' })[sport.fileName] || '12-20';
  const at = Date.parse('2026-' + day + 'T09:02:30Z');
  function due(offsets, options, force) {
    return plan([sport], at, [fixture(sport, at, offsets, options)], force).length;
  }
  assert.equal(due([120 * minute + 1]), 0);
  assert.equal(due([120 * minute, minute, 4 * 60 * minute]), 1);
  assert.equal(due([-1000, 0]), 0);
  assert.equal(due([1]), 1);
  assert.equal(due([]), 0);
  assert.equal(due([minute], { age: 1000 }), 0);
  const failed = { lastAttemptStatus: 'failed', lastAttemptAt: iso(at - 1000) };
  assert.equal(due([minute], { receipt: failed }, true), 0);
  assert.equal(due([minute], { receipt: { ...failed, lastAttemptAt: iso(at - 40000) } }), 1);
  assert.equal(due([], { age: 5 * minute }), 1);
  assert.throws(() => due([minute], { entry: { artifactSha256: 'f'.repeat(64) } }), /Unverified/);
  assert.equal(due([minute], { key: 'foreign' }), 0);
  if (sport.preseasonSportKey) assert.equal(due([minute], { key: sport.preseasonSportKey }), 1);
}

const at = Date.parse('2026-12-20T09:02:30Z');
const byName = name => SPORTS.find(s => s.fileName === name);
const nba = byName('nba'), nhl = byName('nhl'), mlb = byName('mlb');
assert.deepEqual(plan([mlb], at, [fixture(mlb, at, [minute])], true), []);
for (const row of [{ id: null }, { id: ' ' }, { commence_time: 'Sun, 20 Dec 2026 10:00:00 Z' },
                   { commence_time: '2026-12-20T09:03:00' }]) {
  const bad = fixture(nba, at, [minute]);
  bad.bytes = Buffer.from(JSON.stringify([{ ...JSON.parse(bad.bytes)[0], ...row }]));
  bad.entry.artifactSha256 = artifactDigest(bad.bytes);
  assert.deepEqual(plan([nba, nhl], at, [bad, fixture(nhl, at, [minute])]), [nhl]);
}
const due = plan([nba, nhl], at, [fixture(nba, at, [minute]), fixture(nhl, at, [], { age: 5 * minute })]);
assert.deepEqual(due, [nhl, nba]);
assert.deepEqual(selectSportsWithinQuota(due, { remaining: 23 }).selected, [nhl]);
for (const remaining of [undefined, null, NaN, Infinity, -1, 22]) {
  assert.deepEqual(selectSportsWithinQuota(due, { remaining }).selected, []);
}
for (const active of [true, false]) {
  const slots = [];
  let previous = 5 * minute;
  for (let i = 0; i < 120; i++) {
    const tick = Date.parse('2026-12-20T11:00:00Z') + i * minute;
    const games = [(active ? 120 - i : 200) * minute];
    if (plan([nba], tick, [fixture(nba, tick, games, { age: previous })]).length) {
      previous = 0;
      slots.push(i);
    }
    previous += minute;
  }
  assert.equal(slots.length, active ? 120 : 24);
}

const url = s => 'https://api.the-odds-api.com/v4/sports/' + s.sportKey + '/odds/';
const guard = requestBudget([mlb, nhl], { remaining: 29 });
guard(mlb, url(mlb), mlb);
guard(mlb, url(mlb), mlb);
assert.throws(() => guard(mlb, url(mlb), mlb), /reserve/);
guard(nhl, url(nhl), nhl);
const retryGuard = requestBudget([nba], { remaining: 23 });
for (const target of [url(nba).slice(0, -1), url(nhl), url(nba) + '?x=1',
    'https://gamma-api.polymarket.com/odds', 'https://api.the-odds-api.com/v4/sports/basketball_nba_preseason/odds/']) {
  assert.throws(() => retryGuard(nba, target, nba), /target/);
}
let sent = 0;
async function testRetry() {
  await assert.rejects(fetchWithRetry(url(nba), nba, 3, 1, {
    beforeAttempt: (target, query) => retryGuard(nba, target, query),
    fetchImpl: async (_, init) => { assert.equal(init.redirect, 'error'); sent++; throw new Error('lost fixture response'); }
  }), /reserve/);
  assert.equal(sent, 1);
  console.log('Minute dispatch and quota tests passed');
}
testRetry().catch(e => { console.error(e); process.exitCode = 1; });
