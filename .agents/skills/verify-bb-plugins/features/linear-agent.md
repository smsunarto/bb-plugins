# Linear Agent: issues

`linear-agent` serves `bb linear issue` and the task RPCs Captain uses. This file covers those over a stand-in Linear. For sessions that start in Linear, read **Development** in `plugins/linear-agent/README.md`.

## Load the stand-in Linear

Never connect the test instance to a real workspace. The stand-in answers in memory as one team, `OPS`, with issues `OPS-1` to `OPS-3`. Everything above the network is the real plugin: data methods, rate gate, cache and commands.

```bash
LA="$INST/src/plugins/linear-agent"
sed -i 's|"server": "./src/server/server.ts"|"server": "./test/stand-in-linear.ts"|' "$LA/package.json"
"$TB" plugin reload linear-agent
"$TB" linear issue list --project OPS --json | jq -e '[.tasks[].key] | sort == ["OPS-1","OPS-2","OPS-3"]'
```

The doctor always fails linear-agent as `needs-configuration` here, since the instance holds no Linear credentials, and as different from the checkout while the stand-in is loaded. Its commands and RPCs still run. Check these instead:

- The `issue list` above prints the three issues.
- `diff -r -x node_modules -x dist plugins/linear-agent "$LA"` names only `package.json`.

## Drive it

Run the commands from a bb project's thread with `as-thread.sh`, or pass `--project OPS`. Outside a thread, file options need `--machine`.

- **Issues:** `issue create --title "Verify" --project OPS`, `update OPS-4 --status in_progress --due 2027-01-31`, `comment OPS-4 --body hi` and `show OPS-4` each print one JSON value.
- **Files:** `attachment add OPS-4 --file <path> --json` prints the attachment. `attachment get <id> --out <path>` writes the same bytes, and `attachment remove <id>` unlinks it.
- **Threads:** `dispatch OPS-1 --project <proj_...> --provider acp-verify-fake` starts a [free local agent](../SKILL.md#free-agent-turns) and links it. `threads OPS-1` lists it, and `detach OPS-1 --thread <id>` unlinks it. `"$TB" linear status --json | jq .sessions.list` stays empty: a dispatched thread is no Linear agent session.
- **Outage:** after `"$TB" linear stand-in offline`, a write fails with `Linear: offline` and changes nothing. After `online`, the same command works. `"$TB" linear stand-in issues` prints what Linear holds.
- **Refusals:** `issue list --add-label x` is an unknown option, and `issue update OPS-1 --due tomorrow` names `Invalid ISO date`.
- **Beside Tasks:** with `scott-tasks` enabled and set to `linear`, `"$TB" tasks list --project OPS --json` prints the same tasks, since Tasks reads through this plugin. Its `threads`, `attach` and `detach` say `unavailable`: they need an HTTPS app URL, which the instance lacks and the stand-in gives only to Linear Agent. `plugins/scott-tasks/v2/beside-linear-agent.test.ts` covers them.

## Cleanup

```bash
cp plugins/linear-agent/package.json "$LA/package.json"; "$TB" plugin reload linear-agent
"$TB" linear status --json | jq -e '.installations == []'
```

Unloading the stand-in also removes its workspace from the plugin's database.
