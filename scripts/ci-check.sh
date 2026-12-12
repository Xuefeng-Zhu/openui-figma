#!/usr/bin/env bash
set -eu

logs=$(mktemp -d)
trap 'rm -rf "$logs"' EXIT

status=0
"$@" >"$logs/out" 2>"$logs/err" || status=$?
cat "$logs/out"
cat "$logs/err" >&2
if (( status != 0 )); then
  exit "$status"
fi

# Scan separately so a partial line on one stream cannot hide the other.
if LC_ALL=C grep -aiE '(^|[[:space:]])(script[[:space:]]+)?error:' "$logs/out" "$logs/err" >/dev/null; then
  echo "Detected an error in output from $1 despite exit status 0" >&2
  exit 1
else
  # Only grep's no-match status is a pass.
  [[ $? == 1 ]]
fi
