#!/usr/bin/env bash
# Run the test instance's bb CLI as a thread, the way an agent in that thread would.
#
#   .agents/skills/verify-bb-plugins/scripts/as-thread.sh <thread-id> <cwd> <bb args…>
#
# The shared wrapper checks the real owner before it sets the test thread id.
set -eu
: "${TB:?load current.env first: TB must name the test instance bb wrapper}"
[ $# -ge 3 ] || { echo "usage: as-thread.sh <thread-id> <cwd> <bb args…>" >&2; exit 2; }
tid=$1 dir=$2; shift 2
grep -q '^export BB_SERVER_URL=http://127[.]0[.]0[.]1:[0-9]\+ ' "$TB" || {
  echo "refusing: $TB does not route to a loopback test server" >&2
  exit 1
}
export BB_TEST_AS_THREAD=$tid
cd "$dir"
exec "$TB" "$@"
