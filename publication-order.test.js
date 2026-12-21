const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { artifactDigest, buildPublication, readPublicationEntries } = require('./publication-order');
const { SPORTS } = require('./fetch-odds');

const parent = 'a'.repeat(40);
const nextParent = 'b'.repeat(40);
const firstAt = '2026-11-23T00:00:03.000Z';
const firstEplCompletion = '2026-11-23T00:00:01.100Z';
const firstNcaafCompletion = '2026-11-23T00:00:02.200Z';
const nextAt = '2026-11-23T00:05:03.000Z';
const nextEplCompletion = '2026-11-23T00:05:01.100Z';
const nextNcaafCompletion = '2026-11-23T00:05:02.200Z';
const epl = 'epl.json';
const ncaaf = 'ncaaf.json';
const priceBytes = '[{"id":"fixture","price":-110}]';
const baseline = {
  configuredFiles: [epl, ncaaf],
  activeFiles: new Set([epl, ncaaf]),
  attempts: new Map([
    [epl, { gameCount: 1, completedAt: firstEplCompletion }],
    [ncaaf, { gameCount: 1, completedAt: firstNcaafCompletion }]
  ]),
  digests: new Map([[epl, artifactDigest(priceBytes)], [ncaaf, artifactDigest(priceBytes)]]),
  sourceParent: parent,
  observedAtUtc: firstAt
};
const initial = buildPublication(undefined, baseline);
assert.equal(initial.leagues[ncaaf].generation, 1);
assert.equal(initial.leagues[ncaaf].kind, 'available');
assert.equal(initial.leagues[ncaaf].artifactSha256, artifactDigest(priceBytes));
assert.notEqual(initial.leagues[ncaaf].artifactSha256, artifactDigest(priceBytes + '\n'));
assert.equal(initial.leagues[ncaaf].sourceParent, parent);
assert.equal(initial.leagues[epl].observedAtUtc, firstEplCompletion);
assert.equal(initial.leagues[ncaaf].observedAtUtc, firstNcaafCompletion);

const next = {
  ...baseline, sourceParent: nextParent, observedAtUtc: nextAt,
  attempts: new Map([
    [epl, { gameCount: 1, completedAt: nextEplCompletion }],
    [ncaaf, { gameCount: 1, completedAt: nextNcaafCompletion }]
  ])
};
const empty = buildPublication(initial, {
  ...next, attempts: new Map([[ncaaf, { gameCount: 0, completedAt: nextNcaafCompletion }]]),
  digests: new Map([[ncaaf, artifactDigest('[]')]])
});
assert.equal(empty.leagues[ncaaf].generation, 2);
assert.equal(empty.leagues[ncaaf].kind, 'empty');
assert.equal(empty.leagues[ncaaf].artifactSha256, artifactDigest('[]'));
assert.equal(empty.leagues[ncaaf].observedAtUtc, nextNcaafCompletion);
assert.deepEqual(empty.leagues[epl], initial.leagues[epl]);
const failed = buildPublication(empty, {
  ...next, attempts: new Map([[ncaaf, { error: { status: 429 } }]]), digests: new Map()
});
assert.deepEqual(failed.leagues, empty.leagues);
const omitted = buildPublication(empty, {
  ...next, activeFiles: new Set([epl]), attempts: new Map(), digests: new Map()
});
assert.equal(omitted.leagues[ncaaf].generation, 3);
assert.equal(omitted.leagues[ncaaf].kind, 'omitted');
assert.equal(omitted.leagues[ncaaf].artifactSha256, null);
assert.equal(omitted.leagues[ncaaf].observedAtUtc, nextAt);
const stillOmitted = buildPublication(omitted, {
  ...next, activeFiles: new Set([epl]), attempts: new Map(), digests: new Map()
});
assert.deepEqual(stillOmitted.leagues, omitted.leagues);
const resumed = buildPublication(omitted, next);
assert.equal(resumed.leagues[ncaaf].kind, 'available');
assert.equal(resumed.leagues[ncaaf].generation, 4);
assert.throws(() => buildPublication(initial, { ...next, digests: new Map() }), /no verified artifact/);
assert.throws(() => buildPublication(initial, { ...next, attempts: new Map() }), /without a successful attempt/);
for (const completedAt of [undefined, 'not a timestamp', '2026-11-23T00:05:04.000Z']) {
  assert.throws(() => buildPublication(initial, {
    ...next, attempts: new Map([[epl, { gameCount: 1, completedAt }]]),
    digests: new Map([[epl, artifactDigest(priceBytes)]])
  }), /invalid completion time/);
}
assert.throws(() => readPublicationEntries({ ...initial, sourceParent: [parent] }), /Invalid odds publication manifest/);
assert.throws(() => readPublicationEntries({ ...initial, version: 2 }), /Invalid odds publication manifest/);
assert.throws(() => readPublicationEntries({
  ...initial, leagues: { [epl]: { ...initial.leagues[epl], artifactSha256: 'bogus' } }
}), /Invalid odds publication/);
const exhausted = structuredClone(initial);
exhausted.leagues[ncaaf].generation = Number.MAX_SAFE_INTEGER;
assert.throws(() => buildPublication(exhausted, next), /version exhausted/);

const script = path.join(__dirname, 'scripts', 'publish-odds.sh');
function git(repo, ...args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function configure(repo) {
  git(repo, 'config', 'user.name', 'Publication fixture');
  git(repo, 'config', 'user.email', 'fixture@example.invalid');
  git(repo, 'config', 'commit.gpgSign', 'false');
}
function publish(repo, expectedParent) {
  return spawnSync('bash', [script], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, ODDS_PUBLICATION_PARENT: expectedParent }
  });
}
function successfulReceipts(publication) {
  return Object.entries(publication.leagues).filter(([, entry]) => entry.kind !== 'omitted')
    .map(([fileName, entry]) => {
      const startedAt = new Date(Date.parse(entry.observedAtUtc) - 1000).toISOString();
      return {
        fileName, gameCount: entry.kind === 'empty' ? 0 : 1, lastFetched: entry.observedAtUtc,
        lastFetchStartedAt: startedAt, lastAttemptAt: entry.observedAtUtc, lastAttemptStatus: 'success'
      };
    });
}
function writeSummary(repo, publication, sports = successfulReceipts(publication),
  lastUpdated = Object.values(publication.leagues).map(entry => entry.observedAtUtc).sort().at(-1) || firstAt) {
  fs.writeFileSync(path.join(repo, 'odds', 'summary.json'), JSON.stringify({ lastUpdated, sports, publication }));
}
function writeArtifact(repo, file, value) {
  fs.writeFileSync(path.join(repo, 'odds', file), value);
}
function stageNcaafObservation(repo, observationParent, bytes) {
  const previous = JSON.parse(git(repo, 'show', `${observationParent}:odds/summary.json`)).publication;
  const gameCount = JSON.parse(bytes).length;
  const publication = buildPublication(previous, {
    ...next, sourceParent: observationParent,
    attempts: new Map([[ncaaf, { gameCount, completedAt: nextNcaafCompletion }]]),
    digests: new Map([[ncaaf, artifactDigest(bytes)]])
  });
  const receipts = successfulReceipts(publication);
  receipts.find(receipt => receipt.fileName === ncaaf).gameCount = gameCount;
  writeArtifact(repo, ncaaf, bytes);
  writeSummary(repo, publication, receipts);
  return publication.leagues[ncaaf];
}
function acquire(repo, expectedParent) {
  const env = { ...process.env, GITHUB_ACTIONS: 'true', FORCE_FETCH: 'false' };
  delete env.ODDS_API_KEY;
  delete env.ODDS_PUBLICATION_PARENT;
  if (expectedParent) env.ODDS_PUBLICATION_PARENT = expectedParent;
  return spawnSync(process.execPath, [path.join(__dirname, 'fetch-odds.js')], {
    cwd: repo, encoding: 'utf8', env
  });
}
// Real disposable remotes with transport failures injected only in the publisher
// subprocess. Git commit/tree/ref behavior remains real, and the test clock
// accounts for delays without sleeping on every production dispatch's npm test.
function transportShim(root) {
  const bin = path.join(root, 'transport-shim');
  fs.mkdirSync(bin);
  const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const datePath = execFileSync('which', ['date'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), String.raw`#!/usr/bin/env bash
set -euo pipefail
state="$ODDS_RETRY_FIXTURE"
case "$1" in
  ls-remote) operation=read; test "$LC_ALL" = C; test "$#" = 5; test "$2 $3 $4 $5" = '--refs --exit-code origin refs/heads/main' ;;
  push) operation=push; test "$LC_ALL" = C; test "$#" = 3; test "$2" = origin ;;
  commit) printf 'commit\n' >> "$state/log"; exec "$ODDS_RETRY_REAL_GIT" "$@" ;;
  *) exec "$ODDS_RETRY_REAL_GIT" "$@" ;;
esac
index=$(cat "$state/index")
index=$((index + 1))
printf '%s\n' "$index" > "$state/index"
printf '%s|%s\n' "$operation" "$3" >> "$state/log"
IFS='|' read -r expected action shift < <(sed -n "$index"p "$state/plan") || exit 99
test "$operation" = "$expected" || exit 99
case "$shift" in
  invalid) printf 'bad-clock\n' > "$state/clock" ;;
  0) ;;
  *) clock=$(cat "$state/clock"); printf '%s\n' "$((clock + shift))" > "$state/clock" ;;
esac
url='https://fixture:FIXTURE_REMOTE_CREDENTIAL@github.com/owner/repo.git/'
transient() {
  printf "fatal: unable to access '%s': The requested URL returned error: 503\n" "$url" >&2
  exit 128
}
advance() {
  PATH="$ODDS_RETRY_ORIGINAL_PATH" "$ODDS_RETRY_REAL_GIT" -C "$ODDS_RETRY_COMPETITOR" push origin HEAD:refs/heads/main >/dev/null 2>&1
}
case "$action" in
  real) exec "$ODDS_RETRY_REAL_GIT" "$@" ;;
  connect) printf "fatal: unable to access '%s': Failed to connect to github.com port 443 after 47 ms: Couldn't connect to server\n" "$url" >&2; exit 128 ;;
  unavailable) transient ;;
  gateway) printf "fatal: unable to access '%s': The requested URL returned error: 504\n" "$url" >&2; exit 128 ;;
  timeout) printf 'error: RPC failed; curl 28 Operation timed out after 900 milliseconds with 0 bytes received\n' >&2; exit 1 ;;
  rpc) printf 'error: RPC failed; HTTP 503 curl 22 The requested URL returned error: 503\nsend-pack: unexpected disconnect while reading sideband packet\nfatal: the remote end hung up unexpectedly\n' >&2; exit 1 ;;
  rpc-contradiction) printf 'error: RPC failed; HTTP 500 curl 22 The requested URL returned error: 503\n' >&2; exit 1 ;;
  signal) printf "fatal: unable to access '%s': The requested URL returned error: 503\n" "$url" >&2; exit 143 ;;
  unexpected-status) printf "fatal: unable to access '%s': The requested URL returned error: 503\n" "$url" >&2; exit 42 ;;
  accepted) "$ODDS_RETRY_REAL_GIT" "$@" >/dev/null 2>&1; transient ;;
  advanced) advance; exec "$ODDS_RETRY_REAL_GIT" "$@" ;;
  auth) printf "fatal: unable to access '%s': The requested URL returned error: 403\n" "$url" >&2; exit 128 ;;
  rejected) printf ' ! [rejected] candidate -> main (non-fast-forward)\n' >&2; exit 1 ;;
  hook) printf "fatal: unable to access '%s': The requested URL returned error: 503\nremote: hook declined\n" "$url" >&2; exit 1 ;;
  unknown) printf 'unknown transport failure\n' >&2; exit 128 ;;
  absent) exit 2 ;;
  absent-transient) printf "fatal: unable to access '%s': The requested URL returned error: 503\n" "$url" >&2; exit 2 ;;
  malformed-error) printf "fatal: unable to access '%s': The requested URL returned error: 503\000\n" "$url" >&2; exit 128 ;;
  uppercase) printf '%s\trefs/heads/main\n' "$(printf '%s' "$ODDS_RETRY_PARENT" | tr '[:lower:]' '[:upper:]')" ;;
  short) printf '%s\trefs/heads/main\n' 'abc123' ;;
  zero) printf '%s\trefs/heads/main\n' '0000000000000000000000000000000000000000' ;;
  wrong-ref) printf '%s\trefs/heads/other\n' "$ODDS_RETRY_PARENT" ;;
  space) printf '%s refs/heads/main\n' "$ODDS_RETRY_PARENT" ;;
  duplicate) printf '%s\trefs/heads/main\n%s\trefs/heads/main\n' "$ODDS_RETRY_PARENT" "$ODDS_RETRY_PARENT" ;;
  no-lf) printf '%s\trefs/heads/main' "$ODDS_RETRY_PARENT" ;;
  blank-line) printf '%s\trefs/heads/main\n\n' "$ODDS_RETRY_PARENT" ;;
  nul) printf '%s\trefs/heads/main\000\n' "$ODDS_RETRY_PARENT" ;;
  partial) printf '%s\trefs/heads/main\n' "$ODDS_RETRY_PARENT"; transient ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'date'), String.raw`#!/usr/bin/env bash
set -euo pipefail
if [[ "$#" = 2 && "$1" = -u && "$2" = +%s ]]; then
  cat "$ODDS_RETRY_FIXTURE/clock"
else
  exec "$ODDS_RETRY_REAL_DATE" "$@"
fi
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'node'), String.raw`#!/usr/bin/env bash
set -euo pipefail
test "$#" = 2
test "$1" = "$ODDS_RETRY_VALIDATOR"
printf 'validate\n' >> "$ODDS_RETRY_FIXTURE/log"
exec "$ODDS_RETRY_REAL_NODE" "$@"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sleep'), String.raw`#!/usr/bin/env bash
set -euo pipefail
test "$#" = 1
[[ "$1" = 1 || "$1" = 2 ]]
printf 'sleep|%s\n' "$1" >> "$ODDS_RETRY_FIXTURE/log"
clock=$(cat "$ODDS_RETRY_FIXTURE/clock")
printf '%s\n' "$((clock + $1 + ODDS_RETRY_SLEEP_EXTRA))" > "$ODDS_RETRY_FIXTURE/clock"
`, { mode: 0o755 });
  return { bin, gitPath, datePath };
}

function verifyTransportRetries(root, sourceRemote) {
  const shim = transportShim(root);
  const read = (action = 'real', shift = 0) => ['read', action, shift];
  const push = (action = 'real', shift = 0) => ['push', action, shift];
  const cases = [
    { name: 'unchanged stage has no transport', plan: [], noChange: true },
    { name: 'unrelated staged file has no transport', plan: [], foreignStage: true, fail: true },
    { name: 'preflight transient connect then 503', plan: [read('connect'), read('unavailable'), read(), push()], sleeps: [1, 2], remote: 'candidate' },
    { name: 'known timeout and transient 504', plan: [read('timeout'), read('gateway'), read(), push()], sleeps: [1, 2], remote: 'candidate' },
    { name: 'same candidate push retries', plan: [read(), push('unavailable'), read(), push('rpc'), read(), push()], sleeps: [1, 2], remote: 'candidate' },
    { name: 'accepted push with lost response', plan: [read(), push('accepted'), read()], remote: 'candidate' },
    { name: 'permanent ref auth', plan: [read('auth')], fail: true },
    { name: 'absent ref', plan: [read('absent')], fail: true },
    { name: 'absent status cannot retry even with transient stderr', plan: [read('absent-transient')], fail: true },
    { name: 'NUL in error cannot authorize retry', plan: [read('malformed-error')], fail: true },
    { name: 'uppercase ref', plan: [read('uppercase')], fail: true },
    { name: 'short ref', plan: [read('short')], fail: true },
    { name: 'null deletion object ref is not advanced', plan: [read('zero')], fail: true },
    { name: 'signal exit on read is untrusted', plan: [read('signal')], fail: true },
    { name: 'unexpected exit on read is untrusted', plan: [read('unexpected-status')], fail: true },
    { name: 'contradictory HTTP read diagnostic is untrusted', plan: [read('rpc-contradiction')], fail: true },
    { name: 'wrong reference', plan: [read('wrong-ref')], fail: true },
    { name: 'space instead of tab', plan: [read('space')], fail: true },
    { name: 'duplicate reference', plan: [read('duplicate')], fail: true },
    { name: 'reference without LF', plan: [read('no-lf')], fail: true },
    { name: 'extra blank ref line', plan: [read('blank-line')], fail: true },
    { name: 'NUL in reference', plan: [read('nul')], fail: true },
    { name: 'untrusted partial ref response', plan: [read('partial')], fail: true },
    { name: 'reference retries exhausted', plan: [read('connect'), read('unavailable'), read('connect')], sleeps: [1, 2], fail: true },
    ...['auth', 'rejected', 'hook', 'unknown', 'signal', 'unexpected-status', 'rpc-contradiction'].map(action => ({
      name: `permanent or unknown push ${action}`, plan: [read(), push(action), read()], fail: true
    })),
    { name: 'push retries exhausted', plan: [read(), push('unavailable'), read(), push('connect'), read(), push('rpc'), read()], sleeps: [1, 2], fail: true },
    {
      name: 'whole-operation maximum network count and delay',
      plan: [read('connect'), read('unavailable'), read(), push('unavailable'), read('connect'), read('unavailable'), read(),
        push('connect'), read('connect'), read('unavailable'), read(), push('rpc'), read('connect'), read('unavailable'), read()],
      sleeps: [1, 2, 1, 2, 1, 1, 2, 2, 1, 2], fail: true
    },
    { name: 'post-push reference transient recovers', plan: [read(), push('unavailable'), read('connect'), read(), push()], sleeps: [1, 1], remote: 'candidate' },
    { name: 'post-push reference unknown', plan: [read(), push('unavailable'), read('duplicate')], fail: true },
    { name: 'post-push reference retries exhausted', plan: [read(), push('unavailable'), read('connect'), read('unavailable'), read('connect')], sleeps: [1, 2], fail: true },
    { name: 'initial parent advanced', plan: [read('advanced')], remote: 'advanced' },
    { name: 'parent advanced after failure', plan: [read(), push('unavailable'), read('advanced')], fail: true, remote: 'advanced' },
    { name: 'parent advances racing a retry', plan: [read(), push('unavailable'), read(), push('advanced'), read()], sleeps: [1], fail: true, remote: 'advanced' },
    { name: 'elapsed cutoff preserves mandatory proof', plan: [read(), push('unavailable', 31), read()], fail: true },
    { name: 'elapsed cutoff still acknowledges accepted candidate', plan: [read(), push('accepted', 31), read()], remote: 'candidate' },
    { name: 'shared budget spent across reference and push', plan: [read('connect', 28), read(), push('unavailable', 2), read()], sleeps: [1], fail: true },
    { name: 'elapsed cutoff during wait', plan: [read('unavailable', 28)], sleeps: [1], sleepExtra: 3, fail: true },
    { name: 'clock regression prevents retry', plan: [read('connect', -1)], fail: true },
    { name: 'invalid clock prevents retry', plan: [read('connect', 'invalid')], fail: true },
    { name: 'invalid initial retry clock preserves normal success', plan: [read(), push()], startClock: 'invalid', remote: 'candidate' },
    { name: 'invalid initial retry clock prevents retry', plan: [read('connect')], startClock: 'invalid', fail: true },
    { name: 'exact elapsed boundary', plan: [read('connect', 29), read(), push()], sleeps: [1], remote: 'candidate' }
  ];
  const repositoryDirectory = path.join(root, 'transport-repository');
  fs.mkdirSync(repositoryDirectory);
  const remote = path.join(repositoryDirectory, 'remote.git');
  const repo = path.join(repositoryDirectory, 'publisher');
  git(root, 'clone', '--bare', sourceRemote, remote);
  git(root, 'clone', remote, repo);
  configure(repo);
  const capturedParent = git(repo, 'rev-parse', 'HEAD');
  stageNcaafObservation(repo, capturedParent, '[{"id":"fixture","price":-105}]');
  git(repo, 'add', '--', 'odds/');
  const publicationTree = git(repo, 'write-tree');

  for (const [index, fixture] of cases.entries()) {
    const state = path.join(root, `transport-case-${index}`);
    fs.mkdirSync(state);
    // Restore only the disposable local repositories after the preceding case's
    // exact remote and candidate assertions. Each case starts at the same
    // immutable parent, without repeating clones or waiting in the test.
    git(remote, 'update-ref', 'refs/heads/main', capturedParent);
    git(repo, 'reset', '--hard', capturedParent);
    if (!fixture.noChange) git(repo, 'read-tree', '--reset', '-u', publicationTree);
    if (fixture.foreignStage) {
      fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'Fixture unrelated change');
      git(repo, 'add', 'unrelated.txt');
    }
    const expectedTree = git(repo, 'write-tree');
    const competitor = path.join(state, 'competitor');
    let advanced = null;
    if (fixture.remote === 'advanced') {
      git(root, 'clone', remote, competitor);
      configure(competitor);
      fs.writeFileSync(path.join(competitor, 'code-only.txt'), 'Actual concurrent code commit.');
      git(competitor, 'add', 'code-only.txt');
      git(competitor, 'commit', '-m', 'Advance main in a transport retry race');
      advanced = git(competitor, 'rev-parse', 'HEAD');
    }
    fs.writeFileSync(path.join(state, 'plan'), fixture.plan.map(step => step.join('|')).join('\n') + '\n');
    fs.writeFileSync(path.join(state, 'index'), '0\n');
    fs.writeFileSync(path.join(state, 'clock'), `${fixture.startClock ?? 1760000000}\n`);
    fs.writeFileSync(path.join(state, 'log'), '');
    const env = {
      ...process.env,
      ODDS_PUBLICATION_PARENT: capturedParent,
      PATH: `${shim.bin}${path.delimiter}${process.env.PATH}`,
      ODDS_RETRY_FIXTURE: state,
      ODDS_RETRY_REAL_GIT: shim.gitPath,
      ODDS_RETRY_REAL_DATE: shim.datePath,
      ODDS_RETRY_REAL_NODE: process.execPath,
      ODDS_RETRY_VALIDATOR: path.join(__dirname, 'scripts', 'validate-staged-publication.js'),
      ODDS_RETRY_ORIGINAL_PATH: process.env.PATH,
      ODDS_RETRY_PARENT: capturedParent,
      ODDS_RETRY_COMPETITOR: competitor,
      ODDS_RETRY_SLEEP_EXTRA: String(fixture.sleepExtra ?? 0)
    };
    delete env.ODDS_API_KEY;
    const result = spawnSync('bash', [script], { cwd: repo, encoding: 'utf8', env });
    assert.equal(result.error, undefined, fixture.name);
    assert.equal(result.status !== 0, Boolean(fixture.fail), `${fixture.name}: ${result.stderr}`);
    assert.doesNotMatch(result.stdout + result.stderr, /FIXTURE_REMOTE_CREDENTIAL/, fixture.name);
    const log = fs.readFileSync(path.join(state, 'log'), 'utf8').trim().split('\n');
    const network = log.filter(line => line.startsWith('read|') || line.startsWith('push|'));
    assert.deepEqual(network.map(line => line.split('|')[0]), fixture.plan.map(step => step[0]), fixture.name);
    assert.deepEqual(log.filter(line => line.startsWith('sleep|')).map(line => Number(line.split('|')[1])), fixture.sleeps ?? [], fixture.name);
    const candidate = git(repo, 'rev-parse', 'HEAD');
    const pushed = network.filter(line => line.startsWith('push|'));
    assert.equal(log.filter(line => line === 'validate').length, fixture.noChange || fixture.foreignStage ? 0 : 1, fixture.name);
    if (fixture.noChange) assert.match(result.stdout, /No odds changes to commit/);
    if (fixture.foreignStage) assert.match(result.stderr, /Refusing to publish unrelated staged files/);
    assert.equal(log.filter(line => line === 'commit').length, pushed.length ? 1 : 0, fixture.name);
    if (pushed.length) {
      assert.equal(git(repo, 'rev-parse', 'HEAD^1'), capturedParent, fixture.name);
      assert.equal(git(repo, 'rev-parse', 'HEAD^{tree}'), expectedTree, fixture.name);
      assert.ok(pushed.every(line => line === `push|${candidate}:refs/heads/main`), fixture.name);
    } else {
      assert.equal(candidate, capturedParent, fixture.name);
      assert.equal(git(repo, 'write-tree'), expectedTree, fixture.name);
    }
    const expectedTip = fixture.remote === 'candidate' ? candidate : fixture.remote === 'advanced' ? advanced : capturedParent;
    assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), expectedTip, fixture.name);
  }
  console.log(`Publication transport retry invariants passed (${cases.length} real local remote fixtures).`);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'odds-publication-'));
try {
  const remote = path.join(root, 'remote.git');
  const winner = path.join(root, 'winner');
  const delayed = path.join(root, 'delayed');
  git(root, 'init', '--bare', '--initial-branch=main', remote);
  git(root, 'clone', remote, winner);
  configure(winner);
  fs.mkdirSync(path.join(winner, 'odds'));
  fs.writeFileSync(path.join(winner, 'odds', 'summary.json'), '{"sports":[]}');
  git(winner, 'add', 'odds/summary.json');
  git(winner, 'commit', '-m', 'Bootstrap the fixture');
  git(winner, 'push', 'origin', 'HEAD:refs/heads/main');
  const capturedParent = git(winner, 'rev-parse', 'HEAD');
  git(root, 'clone', remote, delayed);
  configure(delayed);

  const missingCapture = acquire(winner);
  assert.notEqual(missingCapture.status, 0);
  assert.match(missingCapture.stderr, /must capture the exact odds publication parent/);

  const initialAccepted = buildPublication(undefined, { ...baseline, sourceParent: capturedParent });
  for (const worktree of [winner, delayed]) {
    writeSummary(worktree, initialAccepted);
    writeArtifact(worktree, epl, priceBytes);
    writeArtifact(worktree, ncaaf, priceBytes);
  }
  writeSummary(winner, initialAccepted, []);
  const missingSportReceipts = publish(winner, capturedParent);
  assert.notEqual(missingSportReceipts.status, 0);
  assert.match(missingSportReceipts.stderr, /do not match the successful sports receipt/);
  for (const invalidTiming of [
    { lastFetched: firstAt },
    { lastFetchStartedAt: undefined },
    { lastFetchStartedAt: 'bad timestamp', lastAttemptAt: 'bad timestamp' },
    { lastAttemptAt: firstAt },
    { lastAttemptAt: new Date(Date.parse(firstEplCompletion) - 1000).toISOString() },
    { lastFetchStartedAt: firstAt },
    { lastFetchStartedAt: firstAt, lastAttemptAt: firstAt }
  ]) {
    const receipts = successfulReceipts(initialAccepted);
    Object.assign(receipts[0], invalidTiming);
    writeSummary(winner, initialAccepted, receipts);
    const rejectedTiming = publish(winner, capturedParent);
    assert.notEqual(rejectedTiming.status, 0);
    assert.match(rejectedTiming.stderr, /do not match the successful sports receipt/);
  }
  writeSummary(winner, initialAccepted, successfulReceipts(initialAccepted), firstEplCompletion);
  const prematureSummary = publish(winner, capturedParent);
  assert.notEqual(prematureSummary.status, 0);
  assert.match(prematureSummary.stderr, /observation is later than the summary update/);
  writeSummary(winner, initialAccepted);

  const approved = publish(winner, capturedParent);
  assert.equal(approved.status, 0, approved.stderr);
  const approvedHead = git(remote, 'rev-parse', 'refs/heads/main');
  assert.equal(git(winner, 'rev-parse', 'HEAD^1'), capturedParent);

  // A staggered run must accept its newly recovered successful sport without
  // silently altering an untouched receipt produced by the previous clock contract.
  const compatibilityRepo = path.join(root, 'retained-clock-compatibility');
  git(root, 'clone', remote, compatibilityRepo);
  configure(compatibilityRepo);
  const legacySummary = JSON.parse(fs.readFileSync(path.join(compatibilityRepo, 'odds', 'summary.json'), 'utf8'));
  const legacyReceipt = legacySummary.sports.find(receipt => receipt.fileName === epl);
  legacyReceipt.lastAttemptAt = legacyReceipt.lastFetchStartedAt;
  writeSummary(compatibilityRepo, initialAccepted, legacySummary.sports, legacySummary.lastUpdated);
  git(compatibilityRepo, 'add', 'odds/summary.json');
  git(compatibilityRepo, 'commit', '-m', 'Fixture retains the previously published successful run-start attempt clock');
  const legacyParent = git(compatibilityRepo, 'rev-parse', 'HEAD');
  const nextPublication = buildPublication(initialAccepted, {
    ...next, sourceParent: legacyParent,
    attempts: new Map([[ncaaf, { gameCount: 0, completedAt: nextNcaafCompletion }]]),
    digests: new Map([[ncaaf, artifactDigest('[]')]])
  });
  const repairedReceipts = successfulReceipts(nextPublication).map(receipt => receipt.fileName === epl ? legacyReceipt : receipt);
  writeArtifact(compatibilityRepo, ncaaf, '[]');
  writeSummary(compatibilityRepo, nextPublication, repairedReceipts);
  git(compatibilityRepo, 'add', 'odds/summary.json', `odds/${ncaaf}`);
  const validatedStaggered = spawnSync(process.execPath, [path.join(__dirname, 'scripts', 'validate-staged-publication.js'), legacyParent],
    { cwd: compatibilityRepo, encoding: 'utf8' });
  assert.equal(validatedStaggered.status, 0, validatedStaggered.stderr);
  assert.deepEqual(nextPublication.leagues[epl], initialAccepted.leagues[epl]);
  assert.deepEqual(JSON.parse(git(compatibilityRepo, 'show', ':odds/summary.json')).sports.find(receipt => receipt.fileName === epl), legacyReceipt);
  assert.equal(git(compatibilityRepo, 'diff', '--cached', '--name-only', '--', `odds/${epl}`), '');
  console.log('Staged successful timestamp compatibility passed with untouched legacy retained receipt and immutable artifact.');

  verifyTransportRetries(root, remote);
  const discarded = publish(delayed, capturedParent);
  assert.equal(discarded.status, 0, discarded.stderr);
  assert.match(discarded.stdout, /Discarding this odds publication/);
  assert.equal(git(delayed, 'rev-parse', 'HEAD'), capturedParent);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), approvedHead);

  writeSummary(winner, empty);
  const mismatched = publish(winner, approvedHead);
  assert.notEqual(mismatched.status, 0);
  assert.match(mismatched.stderr, /does not bind the exact producer parent/);

  const advanced = buildPublication(initialAccepted, {
    ...next, sourceParent: approvedHead,
    attempts: new Map([[ncaaf, { gameCount: 0, completedAt: nextNcaafCompletion }]]),
    digests: new Map([[ncaaf, artifactDigest('[]')]])
  });
  writeSummary(winner, advanced);
  writeArtifact(winner, ncaaf, '[]\n');
  const byteMismatch = publish(winner, approvedHead);
  assert.notEqual(byteMismatch.status, 0);
  assert.match(byteMismatch.stderr, /Staged odds bytes do not match the summary/);
  writeArtifact(winner, ncaaf, '[]');

  for (const invalidRetainedReceipt of [
    { lastFetched: nextAt },
    { gameCount: 2 },
    { lastFetchStartedAt: nextAt }
  ]) {
    const receipts = successfulReceipts(advanced);
    Object.assign(receipts.find(receipt => receipt.fileName === epl), invalidRetainedReceipt);
    writeSummary(winner, advanced, receipts);
    const rejectedReceipt = publish(winner, approvedHead);
    assert.notEqual(rejectedReceipt.status, 0);
    assert.match(rejectedReceipt.stderr, /do not match the successful sports receipt|changed its successful run start/);
  }
  const receiptsWithFailure = successfulReceipts(advanced);
  Object.assign(receiptsWithFailure.find(receipt => receipt.fileName === epl), {
    lastAttemptAt: nextAt, lastAttemptStatus: 'failed'
  });
  writeSummary(winner, advanced, receiptsWithFailure, nextAt);

  const later = path.join(root, 'later');
  git(root, 'clone', remote, later);
  configure(later);
  fs.writeFileSync(path.join(later, 'code-only.txt'), 'Concurrent code change.');
  git(later, 'add', 'code-only.txt');
  git(later, 'commit', '-m', 'Advance main during push');
  const laterHead = git(later, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(winner, '.git', 'hooks', 'pre-push'),
    '#!/bin/sh\ncd "$(dirname "$0")/../../../later" && git push origin HEAD:refs/heads/main\n',
    { mode: 0o755 });
  const raced = publish(winner, approvedHead);
  assert.notEqual(raced.status, 0);
  assert.match(raced.stderr, /push failed and main advanced/);
  assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), laterHead);
  assert.equal(git(winner, 'rev-parse', 'HEAD^1'), approvedHead);

  const noRemote = path.join(root, 'missing.git');
  git(later, 'remote', 'set-url', 'origin', noRemote);
  writeSummary(later, { ...advanced, sourceParent: laterHead });
  writeArtifact(later, ncaaf, '[]');
  const unavailable = publish(later, laterHead);
  assert.notEqual(unavailable.status, 0);
  assert.doesNotMatch(unavailable.stdout, /Discarding/);

  // The old result contains both events and must never restore either one
  // when a competing empty or partial observation commits from the same parent.
  const previousBoard = '[{"id":"fixture","price":-110},{"id":"disappeared","price":-120}]';
  for (const [scenario, latestBoard] of [['empty', '[]'], ['partial', priceBytes]]) {
    const current = path.join(root, `current-${scenario}`);
    const stale = path.join(root, `stale-${scenario}`);
    git(root, 'clone', remote, current);
    configure(current);
    const beforeInitial = git(current, 'rev-parse', 'HEAD');
    const initialBoard = stageNcaafObservation(current, beforeInitial, previousBoard);
    const initialPublish = publish(current, beforeInitial);
    assert.equal(initialPublish.status, 0, initialPublish.stderr);

    const sharedParent = git(current, 'rev-parse', 'HEAD');
    git(root, 'clone', remote, stale);
    configure(stale);
    const oldObservation = stageNcaafObservation(stale, sharedParent, previousBoard);
    const winningObservation = stageNcaafObservation(current, sharedParent, latestBoard);
    assert.equal(winningObservation.generation, initialBoard.generation + 1);
    assert.equal(oldObservation.generation, winningObservation.generation);
    assert.notEqual(oldObservation.artifactSha256, winningObservation.artifactSha256);

    const newer = publish(current, sharedParent);
    assert.equal(newer.status, 0, newer.stderr);
    const newerHead = git(current, 'rev-parse', 'HEAD');
    const older = publish(stale, sharedParent);
    assert.equal(older.status, 0, older.stderr);
    assert.match(older.stdout, /Discarding this odds publication/);
    assert.equal(git(stale, 'rev-parse', 'HEAD'), sharedParent);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/main'), newerHead);
    assert.equal(git(remote, 'show', `refs/heads/main:odds/${ncaaf}`), latestBoard);
    const storedSummary = JSON.parse(git(remote, 'show', 'refs/heads/main:odds/summary.json'));
    assert.deepEqual(storedSummary.publication.leagues[ncaaf], winningObservation);
  }

  const quiet = path.join(root, 'quiet');
  git(root, 'clone', remote, quiet);
  configure(quiet);
  const quietParent = git(quiet, 'rev-parse', 'HEAD');
  const now = new Date().toISOString();
  const quietSports = SPORTS.map(sport => ({ sport: sport.sport, fileName: `${sport.fileName}.json`,
    gameCount: 7, lastFetched: now, lastAttemptAt: now, lastAttemptStatus: 'success' }));
  const withdrawn = 'withdrawn.json';
  const quietManifest = { ...initialAccepted, leagues: {
    [withdrawn]: { ...initialAccepted.leagues[epl] }
  } };
  writeSummary(quiet, quietManifest, quietSports);
  const seasonOnly = acquire(quiet, quietParent);
  assert.equal(seasonOnly.status, 0, seasonOnly.stderr);
  assert.match(seasonOnly.stdout, /without a paid odds request/);
  const quietSummary = JSON.parse(fs.readFileSync(path.join(quiet, 'odds', 'summary.json'), 'utf8'));
  assert.equal(quietSummary.publication.leagues[withdrawn].kind, 'omitted');
  assert.equal(quietSummary.publication.leagues[withdrawn].generation, 2);
  assert.ok(quietSummary.sports.length > 0);
  for (const row of quietSummary.sports) {
    assert.deepEqual(row, quietSports.find(old => old.fileName === row.fileName));
  }
  const again = acquire(quiet, quietParent);
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /without a paid odds request/);
  fs.unlinkSync(path.join(quiet, 'odds', 'summary.json'));
  const missingSummary = acquire(quiet, quietParent);
  assert.notEqual(missingSummary.status, 0);
  assert.match(missingSummary.stderr, /summary.json/);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('Publication generations, exact staged bytes, season transitions and Git push races passed.');
