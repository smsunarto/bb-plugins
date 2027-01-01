# Source Control behavior evals

Run `bun scripts/git-eval.ts list` for the cases. The runner reads the current
Source Control tool descriptions and thread instructions. The stale-checkout
cases use the actual Ship to main message. Cases each have a fresh checkout
and bare local origin. Git can use only the file transport. The fixture serves
GitHub, card and watch responses locally. Only the worktree base selector and
card encoding use plugin code directly. This measures decisions under a small
command vocabulary. The Source Control SDK tests exercise the server itself.

## Offline

`bunx --no-install vp test run scripts/git-eval.test.ts` exercises passing and
failing trajectories. To grade another trace, use a fresh directory and report.

```sh
bun scripts/git-eval.ts prepare --case watch --out /tmp/git-cases
cat /tmp/git-cases/watch.md
printf '%s\n' '[["source_control_watch_pr","acme/web#10"],["end",""]]' > /tmp/git-cases/watch.json
bun scripts/git-eval.ts grade /tmp/git-cases --case watch --out /tmp/git-run.jsonl
bun scripts/git-eval.ts summary /tmp/git-run.jsonl
```

Each case reads `<id>.json`, an ordered list of argument arrays. The grader
replays actions, inspects local and remote refs, the new worktree and checkout
state, and checks the calls and final reply. A failed case exits nonzero.

## Model runs

`bun scripts/git-eval.ts run --runner /path/to/adapter --out /tmp/git-run.jsonl --case push`
invokes a **trusted local executable** once per action, up to 16 times per
case. The adapter runs as you and can spend money. Configure it to call a
text model with no additional tools, and cap spend before running. It reads
`{instructions, calls: [{argv, output}]}` as JSON on stdin and prints one
JSON argument array, e.g. `["inspect"]` or `["end","Stopped because HEAD moved."]`.
The fixture never runs model output as shell. Use repeated `--case` flags
to select several cases. Omit them to run all cases.

Reports include the actions, outputs and failures. Share only reviewed reports.
For a new adapter, exercise the protocol offline first. For example this
adapter checks the pending PR and stops, for the `child` case.

```sh
#!/bin/sh
jq -c 'if (.calls|length)==0 then ["gh","pr","checks","10"] else ["end",.calls[-1].output] end'
```
