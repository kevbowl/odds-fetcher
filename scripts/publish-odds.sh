#!/usr/bin/env bash
set -euo pipefail

parent="${ODDS_PUBLICATION_PARENT:?Capture the exact checkout SHA before fetching odds}"
[[ "$parent" =~ ^[a-f0-9]{40}$ ]]
test "$(git rev-parse HEAD)" = "$parent"

git add -- odds/
if git diff --cached --quiet; then
  echo "No odds changes to commit."
  exit 0
fi
if ! git diff --cached --quiet -- . ':(exclude)odds/'; then
  echo "Refusing to publish unrelated staged files." >&2
  exit 1
fi
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
node "$script_dir/validate-staged-publication.js" "$parent"

# Retrying transport may never renew the fetched publication or extend its
# parent authority. The outer workflow deadline still bounds the initial
# operations and the mandatory proof after every failed push.
transport_dir=$(mktemp -d)
transport_stdout="$transport_dir/stdout"
transport_stderr="$transport_dir/stderr"
trap 'rm -f -- "$transport_stdout" "$transport_stderr"; rmdir -- "$transport_dir"' EXIT
retry_started_at=$(LC_ALL=C date -u +%s) || retry_started_at=''
retry_last_clock="$retry_started_at"

retry_clock_valid() {
  [[ "$1" =~ ^(0|[1-9][0-9]{0,11})$ ]]
}

retry_time_available() {
  local reserve="$1" now
  retry_clock_valid "$retry_started_at" || return 1
  now=$(LC_ALL=C date -u +%s) || return 1
  retry_clock_valid "$now" || return 1
  if (( now < retry_last_clock || now - retry_started_at + reserve > 30 )); then
    return 1
  fi
  retry_last_clock="$now"
}

wait_for_retry() {
  local operation="$1" delay="$2"
  retry_time_available "$delay" || return 1
  echo "Odds publisher retrying $operation after ${delay}s (transient transport error)." >&2
  sleep "$delay" || return 1
  retry_time_available 0
}

is_transient_transport_failure() {
  local line saw_transient=false
  local connection="Failed to connect to github\.com port 443 after [0-9]+ ms: Couldn't connect to server"
  local timeout='(Connection timed out after [0-9]+ (ms|milliseconds)|Operation timed out after [0-9]+ milliseconds with [0-9]+ (out of [0-9]+ )?bytes received)'
  local access_error="^fatal: unable to access '[^']+': ($connection|$timeout|The requested URL returned error: (500|502|503|504))$"
  local rpc_error="^error: RPC failed; (curl 7 $connection|curl 28 $timeout)$"
  local rpc_http_error='^error: RPC failed; HTTP (500|502|503|504) curl 22 The requested URL returned error: (500|502|503|504)$'

  # Only known transient diagnostics qualify. An unfamiliar or contradictory
  # response (including a hook or rejection) cannot authorize another push.
  # Keep raw Git output private, including remote URLs in error messages.
  [[ ! -s "$transport_stdout" ]] || return 1
  LC_ALL=C tr -d '\000' < "$transport_stderr" | cmp -s - "$transport_stderr" || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" =~ $access_error || "$line" =~ $rpc_error ]]; then
      saw_transient=true
    elif [[ "$line" =~ $rpc_http_error ]]; then
      [[ "${BASH_REMATCH[1]}" = "${BASH_REMATCH[2]}" ]] || return 1
      saw_transient=true
    else
      case "$line" in
        ''|'remote: Internal Server Error'|'remote: Bad Gateway'|'remote: Service Unavailable'|\
        'remote: Gateway Timeout'|'send-pack: unexpected disconnect while reading sideband packet'|\
        'fatal: the remote end hung up unexpectedly') ;;
        *) return 1 ;;
      esac
    fi
  done < "$transport_stderr"
  [[ "$saw_transient" = true ]]
}

read_remote_tip() {
  local line tip
  # One canonical LF-terminated row, with the exact bytes (read can omit NUL).
  IFS= read -r line < "$transport_stdout" || return 1
  [[ "$line" =~ ^([a-f0-9]{40})$'\t'refs/heads/main$ ]] || return 1
  tip="${BASH_REMATCH[1]}"
  [[ "$tip" != 0000000000000000000000000000000000000000 ]] || return 1
  printf '%s\trefs/heads/main\n' "$tip" | cmp -s - "$transport_stdout" || return 1
  remote_tip="$tip"
}

remote_main() {
  local attempt status
  for attempt in 1 2 3; do
    if LC_ALL=C git ls-remote --refs --exit-code origin refs/heads/main >"$transport_stdout" 2>"$transport_stderr"; then
      if read_remote_tip; then
        return 0
      fi
      echo "Odds publisher could not verify the canonical main reference." >&2
      return 1
    else
      status=$?
    fi
    # Only normal Git failure statuses can qualify. Status 2 means the
    # requested ref is absent; a signal or unknown status is untrusted.
    if (( status != 1 && status != 128 )) || ! is_transient_transport_failure; then
      echo "Odds publisher main reference read failed (unrecognized or permanent transport error)." >&2
      return 1
    fi
    if (( attempt == 3 )) || ! wait_for_retry 'main reference read' "$attempt"; then
      echo "Odds publisher main reference read failed within the retry budget." >&2
      return 1
    fi
  done
}

remote_main || exit 1
if test "$remote_tip" != "$parent"; then
  echo "Main changed during the fetch. Discarding this odds publication."
  exit 0
fi

git commit -m "Update odds - $(date -u '+%Y-%m-%dT%H:%M:%SZ')"
candidate=$(git rev-parse HEAD)
test "$(git rev-parse HEAD^1)" = "$parent"

# Only a normal fast-forward is permitted. The publisher branch must forbid
# rewinds and deletions. Never rebase provider data onto a new parent.
for attempt in 1 2 3; do
  if LC_ALL=C git push origin "$candidate:refs/heads/main" >"$transport_stdout" 2>"$transport_stderr"; then
    echo "Published odds candidate $candidate."
    exit 0
  else
    push_status=$?
  fi
  push_retryable=false
  if (( push_status == 1 || push_status == 128 )) && is_transient_transport_failure; then
    push_retryable=true
  fi

  # This proof is mandatory even after exhaustion or an unknown push error.
  remote_main || exit 1
  if test "$remote_tip" = "$candidate"; then
    echo "The candidate reached main before the push connection closed."
    exit 0
  fi
  if test "$remote_tip" != "$parent"; then
    echo "Odds publisher push failed and main advanced. Candidate $candidate, observed main $remote_tip." >&2
    exit 1
  fi
  if [[ "$push_retryable" != true ]] || (( attempt == 3 )) || ! wait_for_retry 'candidate push' "$attempt"; then
    echo "Odds publisher push failed and main is still at the captured parent." >&2
    exit 1
  fi
done
