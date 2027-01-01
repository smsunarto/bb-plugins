---
name: verify-bb-plugins
description: Drive bb-plugins features in the shared bb test instance and capture browser proof. Use when verifying a plugin change in the real bb UI, reproducing plugin behavior, or collecting handoff evidence.
---

# Verify bb plugins

Prove a plugin's user path in the web UI of the reserved bb test instance. This skill owns the procedure. The limits on the test instance and the rules for live are in [AGENTS.md](../../../AGENTS.md), under **Test bb** and **Landing and live**.

## Ground rules

- The instance is a systemd user service on Dev PC. Its ports, data, HOME and source copy persist between runs. Mac and iOS checks use the same server.
- Use only the `server` URL and `cli` wrapper that the launcher prints.
- Keep live databases, accounts, provider homes, webhooks, machine identities, credentials and `.env` files off the instance. GitHub is the one shared login. For any other, follow the `secrets` skill with test-only credentials.
- Point fixtures only at test resources. Stop and delete only what this run created.
- Judge UI and capture evidence in the web browser, not the desktop app. Use bb Monokai, Dark and the SF Pro UI font, never a fallback font.
- Keep private data out of proof.

## Launch

1. Reserve the shared instance on Dev PC from the checkout root. A crew thread first takes the integration turn its Captain assigned.

   ```bash
   bun scripts/test-instance.ts status
   bun scripts/test-instance.ts up
   ```

   - If busy, finish available offline work first. Never spawn a fallback server or clear another reservation. When verification is the only step left:
     - **Crew thread:** report `Blocked:` to your Captain with the owner, and wait to be resumed.
     - **Any other thread:** read the owner and expiry from `status`, and run `up` again once the instance is released or the reservation expires. If you can't wait, hand off and say the flow is not verified.
   - `up` starts or reuses the dedicated service and mirrors the checkout. The reservation lasts one hour by default. Pass `--hours <n>` to `up` or `sync` for longer checks.
   - To rebuild on save, run `"$TB" plugin dev` on the plugin's folder in the instance's source copy. Inspect its source, status and logs through `"$TB"` too.
   - Before rechecking edits, stop your dev watcher and run `bun scripts/test-instance.ts sync`. If the service stopped or your reservation expired, run `up` and confirm your source again.
   - Ready means exit 0 and a printed `server`, `cli`, and `reloaded` line. A `FAILED` line means a mirrored write did not apply: read it before driving.
   - A first `up` installs dependencies and builds every plugin, which can take well over two minutes; a relaunch on kept data takes about two. Run it in the background or with a timeout of at least 10 minutes, and wait for it to exit. Its output appears only at the end.
   - Note every `exceptions` line for the handoff.
   - After every `up` and `sync`, run `bun scripts/ui-font.ts apply`. It installs SF Pro on the host when missing, then makes sure the instance has bb Monokai, its theme, and `uiFont` SF Pro, which `sync` normally mirrors from live. It refuses, changing nothing, when the instance is not this launcher's running instance or the wrapper does not reach it. Done means it exits 0.

2. Start a run once. This writes the run's variables to a file that every later shell loads:

   ```bash
   INST=~/.bb-test/instances/shared
   RUN="verify-$BB_THREAD_ID-$(date +%Y%m%d-%H%M%S)"
   mkdir -p "$BB_THREAD_STORAGE/verify/$RUN"
   printf 'INST=%s\nTB=%s\nURL=%s\nRUN=%s\nEV=%s\n' "$INST" "$INST/bb" \
     "http://127.0.0.1:$(jq -r .serverPort "$INST/state.json")" "$RUN" \
     "$BB_THREAD_STORAGE/verify/$RUN" > "$BB_THREAD_STORAGE/verify/current.env"
   ```

3. Begin every later shell command with `set -a; . "$BB_THREAD_STORAGE/verify/current.env"; set +a`.
   - `TB` is the bb CLI routed to the test server. Send every test CLI call through `"$TB"`; a bare `bb` targets live.
   - `RUN` names the browser session. `EV` is the evidence directory, which survives cleanup and release.
   - `URL` changes when `up` relaunches on new ports. Rewrite `current.env` with the same `RUN` after a relaunch.

## Doctor

Run the doctor before the first drive, after any bb restart, and after any drive that failed or surprised you:

```bash
.agents/skills/verify-bb-plugins/scripts/doctor.ts --plugin <id> [--plugin <id>]...
```

- It is read-only. It checks that the instance process is alive and its server answers, that `"$TB"` reaches this instance's data dir, that the bb version matches `state.json`, that the theme is bb Monokai, that the host has SF Pro, and that the instance's UI font is live's.
- For each `--plugin`, it also checks that the plugin is enabled, running, and loaded from the instance's source copy, that the copy matches the checkout, and that the running build is newer than the copy. A stale build prints the `"$TB" plugin reload <id>` fix.
- Exit 0 means drive. On any `FAIL` line, run the `fix:` it prints, then run the doctor again.
- Without `--plugin` it checks every plugin loaded from the source copy, without the freshness check.

## Drive

1. Open one browser session per run. Reuse it for all sizes and states. Use the shared server's authenticated GitHub reads for normal PR checks. Do not launch parallel browser processes or build a mock just to work around a missing login. Use Aside for signed-in browser work. For local checks that touch no accounts, use headless agent-browser. Set the viewport and dark media before the first `open`:

   ```bash
   agent-browser --session "$RUN" set viewport 1920 1080 2
   agent-browser --session "$RUN" set media dark
   agent-browser --session "$RUN" open "$URL"
   agent-browser --session "$RUN" wait 'button[aria-label^="New thread"]'
   ```

   - The New thread control can be icon-only. Check its accessible label before driving the page.
   - The instance mirrors live's theme, plugin settings, and keybindings, and skips onboarding. Confirm Dark and Monokai with the [bb Monokai](features/bb-monokai.md) baseline probe before judging any visual result.
   - Confirm the page draws SF Pro, live's UI font, before the first screenshot, and again after a viewport change or relaunch: `bun scripts/ui-font.ts check --session "$RUN"`. It catches a wrong setup: the page's UI font stack is not SF Pro's (uiFont Inter, or bb Monokai not applied), or an element it inserts with the SF Pro stack fell back because the font is missing. It exits 1 with the `fix:` to run. `phone-shot.ts shot` runs the same check itself.
   - Known limit: bb core's mobile E2E harness (`apps/mobile/e2e` in bb core) runs core's own backend in Inter. This flow does not configure it, so an iOS-app E2E screenshot from that harness is not SF Pro evidence.
   - Run `agent-browser skills get core` once per thread for the current command reference.

2. Read the [feature map](features/README.md) and follow the file for each feature the change touches. Drive every entry point the file lists for the changed behavior, not just the easiest one.

3. Drive the controls a user drives:
   - Act through roles and accessible names (`find role button click --name …`, snapshot refs). Use a CSS selector only where a feature file names it as a stable handle.
   - After each action, wait on the expected condition (`wait --text`, `wait --url`, `wait --fn`), bounded by `--timeout`. Use a fixed sleep only where a feature file says no condition exists.
   - Drive one command at a time. Concurrent commands on one session race the page.

4. **If a drive fails or the page looks wrong:** run the doctor, then reload `"$URL"` before retrying. Report a failure that persists after a healthy doctor and a reload as a product gap, with its evidence.

## Free agent turns

Many features render only after an agent turn: a thread's environment, message directives, UI blocks, rule delivery. Drive those turns with `scripts/fake-agent.mjs`, a local ACP agent with no model and no network, instead of a paid provider.

1. Register it on the test instance, after recording the current list. bb stores `customAgents` as a JSON string, and the `jq -e` guard stops an empty result from overwriting it:

   ```bash
   "$TB" plugin config provider-acp --json \
     | jq -r '.values.customAgents // "" | if . == "" then "[]" else . end' > "$EV/acp-before.json"
   NEW=$(jq -ce --arg c "$PWD/.agents/skills/verify-bb-plugins/scripts/fake-agent.mjs" \
     --arg r "$EV/reply.md" --arg l "$EV/fake-agent.jsonl" \
     '. + [{id: "verify-fake", displayName: "verify fake (local, no model)", command: $c,
            env: {FAKE_AGENT_REPLY: $r, FAKE_AGENT_LOG: $l}}]' "$EV/acp-before.json") \
     && "$TB" plugin config provider-acp set customAgents "$NEW"
   "$TB" provider list --json | jq -c '.[] | select(.id == "acp-verify-fake") | .available'
   ```

   The last command prints `true`. Run it from the repository root so `$PWD` resolves.

2. Write the reply the agent should give into `$EV/reply.md`, such as a message holding a directive or a ` ```ui ` block. A `{{ECHO}}` in it is replaced by the full prompt bb sent, which proves what context and instructions reached the agent. `$EV/fake-agent.jsonl` logs every message.
3. Start turns only on this provider: `"$TB" thread spawn --project <id> --provider acp-verify-fake --prompt hello --json`, `"$TB" thread tell <id> …`, or a composer whose model picker shows `verify fake`. Any other provider is a paid turn.
4. Restore the list when done: `"$TB" plugin config provider-acp set customAgents "$(cat "$EV/acp-before.json")"`.

- `thread spawn --environment <checkout>` plus one fake turn gives a fixture thread its environment, which Source Control, Kitchen Sink, and other thread panels need. A `--send-at` thread has none until its first turn.
- Point a plugin's background-agent setting at it, such as Source Control's `guideProvider`, before opening a surface that would start a hidden run. Restore it with `"$TB" plugin config <id> unset <key>`.
- `sync` never copies live's `customAgents`, so the fake agent survives it. Live's own custom agents are not on the test instance.
- The fake agent proves plugin plumbing, not model behavior. A step that depends on what a real model decides stays unverified.

## Evidence

Save everything under `$EV`, which survives cleanup and release:

- Capture the state before the action, the action's result, and the final URL:

  ```bash
  agent-browser --session "$RUN" screenshot "$EV/01-before.png"
  agent-browser --session "$RUN" screenshot "$EV/02-after.png"
  agent-browser --session "$RUN" get url > "$EV/url.txt"
  agent-browser --session "$RUN" snapshot -i -c > "$EV/after.snapshot.txt"
  ```

- Open and inspect each screenshot. A successful command is not visual proof.
- Prove side effects through a second view: read stored state back with `"$TB" … --json` or reopen the surface after a reload.
- For a match or alignment claim, measure the same property on the reference and the result with one `eval` probe.
- Write `$EV/result.md` with the feature and entry point, the expected and observed result, the bb version, `RUN`, and any unreachable path with its missing precondition.
- **If the change affects sub-pixel sizes, UI a phone renders, or a thread side-panel tab:** run the matching [UI checks](references/ui-checks.md).

## Cleanup

While you still own the reservation, including after a failed check:

1. Close this run's browser session: `agent-browser --session "$RUN" close`.
2. Delete fixture records this run created: `"$TB" project delete <project-id> --yes` deletes a fixture project and its threads. Then remove `$BB_THREAD_STORAGE/verify/$RUN-fixtures`.
3. Restore any setting the run changed, as each feature file's Gotchas say.
4. Confirm the proof survived: `test -s "$EV/result.md" && ls "$EV"`.
5. Stop your dev watcher and run `bun scripts/test-instance.ts release`. Keep the server warm and its data intact. If cleanup failed, name what remains in your report. A crew thread also tells its Captain about the release and any failed cleanup.

## Helpers

- `scripts/doctor.ts [--name <instance>] [--plugin <id>]...` is the read-only health check described under Doctor. The thread and checkout must own the reservation.
- `scripts/fake-agent.mjs` is the free local agent described under Free agent turns. It reads `FAKE_AGENT_REPLY` and `FAKE_AGENT_LOG` from its environment.
- `scripts/desktop-frame.js` makes the test browser draw bb's framed macOS window. Use it when a layout depends on that frame: launch the session with `agent-browser --session <id> --init-script <path> open "$URL"`. It proves layout only, not the native app.
- `scripts/as-thread.sh <thread-id> <cwd> <bb args…>` runs the test CLI as a thread, for commands that act on the calling thread. The wrapper checks ownership before switching to the fixture id. The helper refuses any server that is not a loopback test port.
- The repository owns the instance lifecycle: `bun scripts/test-instance.ts up|sync|status|release`. Its header documents the layout.

## Gotchas

- A bb restart stops this agent's background shells and subagents, but not the test server, which runs in its own unit. If the doctor fails `instance … is not running`, run `up` again; it relaunches on the kept data in about two minutes, and fixtures survive.
- The reservation expires independently of the service. Check `status` before a handoff. Keep the slot only while testing.
- After live upgrades bb, `sync` exits 1 with `test runs bb <old>, live <new>`. Run `up`, which relaunches the server at live's version on the kept data.
- The service isolates HOME, XDG, temp and caches under `$INST/home`. Its `gh` helper obtains the active github.com login at call time. Confirm a read through `"$TB" slopcop status --json | jq '{ghAvailable,ghLogin}'` when SlopCop is enabled. GitHub writes are real. Follow the authorization and privacy rules in AGENTS.md. Other provider logins stay separate. Use the fake agent for turns.
- On a layout mismatch, keep the data and report the launcher error. Never delete the shared instance or start a per-thread substitute.
- A relaunched browser session forgets `set viewport` and `set media dark`, and the app renders light. Run both again and reopen the page whenever agent-browser prints `launched browser`.
- `up` and `sync` exit 1 when a plugin live has enabled is not running there, such as one in a build error: `live bb plugin config <id> --json failed`. The server can still be up. Changed paths stay in `$INST/pending.json` until a run installs and reloads them, so the next `up` or `sync` retries them. Run the doctor after the next successful sync. Report the live plugin's state in the handoff.
- Plugin keybindings register a few seconds after `New thread` renders. A bound key pressed earlier does nothing. See [Vimium](features/vimium.md).
- Home autofocuses the composer, and composer drafts persist across reloads. A bare key pressed there types into the draft. Press `Escape` first, and clear a stray draft before capturing evidence.
- A row's hover buttons in the sidebar sit under the row's full-size link, so `click @ref` refuses them. See [GTD Sidebar](features/gtd-sidebar.md).
