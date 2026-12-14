#!/usr/bin/env bash
# From the repository root on Linux:
# bun scripts/test-instance.ts up --hours 1
# bash plugins/scott-tasks/v2/conformance.sh
# Captain's fault-injection tests own an in-process fake. Run those unchanged,
# then exercise every method with the same client over BB's actual RPC transport.
set -euo pipefail
echo "Captain client unit tests (fake transport)"
(cd plugins/captain && bun run test src/server/tasks-v2.test.ts)
(cd plugins/scott-tasks && bun run test v2/backend.test.ts)
instance=$(bun scripts/test-instance.ts sync)
bun scripts/ui-font.ts apply
cli=$(awk '$1=="cli"{print $2}' <<<"$instance")
source_root=$(awk '$1=="source"{print $2}' <<<"$instance")
dir="$source_root/plugins/scott-tasks"
[[ -x "$cli" && "$dir" != "$(realpath plugins/scott-tasks)" ]]
"$cli" plugin source scott-tasks | grep -F "resolved: path:$dir"
cmp plugins/scott-tasks/server.ts "$dir/server.ts"
"$cli" plugin config scott-tasks | grep 'backend = "local"'
"$cli" tasks list --json
health(){
 "$cli" plugin list --json | jq -e '.plugins[] | select(.id=="scott-tasks") | {status,app,errors:.handlerStats.errorCount} | select(.status=="running" and .app.hasApp==false and .app.bundle==null and .errors==0)'
}
health
restore(){
 cp plugins/scott-tasks/server.ts "$dir/server.ts"
 "$cli" plugin config scott-tasks set backend local
 "$cli" plugin reload scott-tasks
 rm -f "$dir/conformance-base.ts" "$dir/probe.js"
 "$cli" tasks list --json
 health
}
trap restore EXIT
"$cli" plugin config scott-tasks set backend linear
db="$(dirname "$cli")/data/plugins/scott-tasks/data.db"
before=$(sha256sum "$db" "$db-wal")
for verb in move 'project create' 'project update' 'project link' 'folder list' 'label list' 'preset list' seed-demo; do
 read -ra args <<<"$verb"
 if output=$("$cli" tasks "${args[@]}" 2>&1); then exit 1; fi
 grep -F 'managed in Linear' <<<"$output"
done
sha256sum --check <<<"$before"
"$cli" tasks project list --json
bun build plugins/scott-tasks/test/conformance.ts --target=node --external zod --external @get-bb/plugin-sdk --outfile="$dir/probe.js"
cp "$dir/server.ts" "$dir/conformance-base.ts"
cat >"$dir/server.ts" <<'TS'
import plugin from "./conformance-base";
import { isolated } from "./probe.js";
export default (bb: Parameters<typeof plugin>[0]) => plugin(isolated(bb));
TS
"$cli" plugin reload scott-tasks
echo "Captain behavioral checks over registered Tasks RPCs"
"$cli" tasks conformance
