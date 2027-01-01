# bb-plugins

Plugins for bb, the agent IDE, with the packages they share.

## Dev Commands

- **In a new worktree:** run `bun install` before you commit. It links `@bb-plugins/ui` and installs the Git hooks. After an install with `VP_GIT_HOOKS=0` or `--ignore-scripts`, Git commits and pushes with no checks and no warning. Run `vp config --no-agent` to restore the hooks, and `git hook run pre-commit` to confirm they run.
- Run `bb plugin dev <test-plugin-path>` against the shared [test bb](#test-bb); reuse a watcher only when its instance and source path match this task.
- Run `vp check` for format, lint and types, `vp test run <file>` for a focused test, and `vp run check:affected` before handoff. Use `bunx --no-install vp` if the global CLI is absent.
- **Test memory limit:** a run stops the worker that takes it over 8 GB, all its processes together. Fix the runaway first; if the tests really need more, set `BB_TEST_MEMORY_GB=<n>`. `bun test` has no limit, so never use it here; most folders stop it at once.
- **Keep the suite small.** It should finish in about a minute. Test each behavior once, at the cheapest level that catches it breaking.
  - Write tests for a feature's main path, data loss, duplicate or unauthorized writes, secrets, and migrations. For a bug fix, extend an existing test or add one that fails without the fix.
  - Check layout, motion, and styling on the test bb. Write a browser test only when jsdom can't show the failure and the failure would do harm, such as a press landing on the wrong button.
  - Browser tests run inside Chromium with Vitest Browser Mode ([config](vite.browser.config.ts)), from the repo root only. Name them `*.desktop.test.ts` (mouse), `*.phone.test.ts` (touchscreen) or `*.browser.test.ts` (both). Don't launch Playwright from a test.
  - When a change replaces a behavior, delete the tests it makes redundant.
- Import tests from `vite-plus/test`. Keep shared dependency versions in the root catalog. Declare cross-plugin test dependencies as `workspace:*` devDependencies.

## Dev Preferences

- Author plugins directly against `@get-bb/plugin-sdk`: `defineRpcContract` + `bb.rpc.register`, `cliCommand`/`defineCli` + `bb.cli.register`, `bb.agents.registerTool`, and `useRpc` with TanStack Query in the app. Read `plugins/source-control` for the reference layout. Workspace packages under `packages/` export source, never `dist/`.
- Check for an SDK API before writing your own. When the SDK has no slot or prop for the need, a DOM hack that follows [DOM hacks](.agents/skills/bb-plugin-ui/references/dom-hacks.md) is allowed without asking. Ask the user before any other hacky approach.
- Never start work on bb's core app without the user's explicit approval. If a feature is possible only there, say so and ask.
- **Before adding, changing, styling or reviewing anything a plugin renders:** read [bb-plugin-ui](.agents/skills/bb-plugin-ui/SKILL.md).
- Before adding or changing an agent tool, or reviewing its description, read and follow [tool-descriptions](.agents/skills/tool-descriptions/SKILL.md).
- Keep agent-facing text (thread instructions, prompts, tool descriptions) in `<plugin>/instructions/` and read it with `instructionFiles` from `@bb-plugins/instructions`. Tool descriptions go in `instructions/tools/<tool>.md`, with an optional `<tool>.instructions.md` thread snippet. Agent Instructions → Plugins edits these files, so do not inline agent text in code.
- **Before writing code that works around a bb defect, and after a bb upgrade:** read [bb workarounds](docs/workarounds.md).

## Effect

- **Before writing any Effect code:** read `node_modules/effect/AGENTS.md` **completely**, and follow its links when needed. For APIs it doesn't cover, search `node_modules/effect/src`.
- Bind Effect to the Plugin SDK in plugin server entries only through `makePluginRuntime` from `@bb-plugins/effect-bridge`. Read `packages/effect-bridge/src/effect-bridge.ts` before wiring a runtime. Keep host entries and modules the app bundle imports free of Effect.

## Local-first plugin design

Plugins must stay useful when connections are slow, drop, or fail one at a time.

- **Topology:** treat the UI client, bb server and checkout host as separate machines. Support a desktop with a local server, a Mac on a remote server with the checkout on either machine, and a phone on a remote server with a separate checkout host. A phone has no checkout or CLI. Reaching the server doesn't mean the checkout host is up.
- **Platforms:** support macOS and Ubuntu for server and host code, mixed connections included. Detect the platform and tools where each operation runs. Use portable APIs, and handle differences in CLI flags, tool locations, filename case and permissions. Keep macOS-only integrations optional, with a usable Ubuntu path.
- **Scoped work:** send reads and commands through the SDK to the host and checkout that own the resource. Resolve known identities directly. Keep fleet-wide discovery off the path the user waits on, and show independent results as they arrive.
- **Failure isolation:** a slow repository, sleeping laptop or disconnected host must not block anything unrelated. Bound deadlines, concurrency and retries. Share duplicate reads, cancel obsolete work where supported, and reject late results for a selection the user has left.
- **Connection lifecycle:** poll only while the surface is visible and connected. Stop looking for missing resources, offer an explicit retry, and reconcile after a reconnect. Retry a write only when repeating it is safe.
- **Consistency:** share one revision-aware copy of data between cards, lists and detail views. Leave writes with their owner, and show pending and failed ones. Cached state must not imply that a write or review succeeded.
- **Verification:** check server and checkout-host behavior on macOS and Ubuntu, mixed connections included, and report any platform you didn't test.
  - Cover the supported topologies with cold and warm caches, latency, disconnection and reconnect.
  - Assert that the selected resource becomes usable while an unrelated host is still pending, and that a stale response can't replace newer data.
  - Measure the whole interaction, and separate client-to-server latency from server-to-host work.

## Performance and resource use

Every enabled plugin shares bb's page, server and host daemon, so costs add up. Keep CPU, memory, network and disk use low. When the cheaper design would weaken correctness or failure recovery, keep reliability and state the tradeoff.

- **Fleet fan-out on a default path:** a tool or RPC that waits for every host runs at the slowest host's speed. Default to the calling thread's environment and host, matching canonical paths. Make wider discovery an explicit argument. When you fix one caller of a shared discovery helper, check the others.
- **Heavy payloads:** inline media or large blobs in thread events, startup context or turn input bloat bb's database and everything that parses them. Pass files or attachment references. Parse large JSON once, not on every poll.
- **UI costs,** such as stylesheets, layout, renders and bundle size: see [Rendering cost](.agents/skills/bb-plugin-ui/SKILL.md#rendering-cost).
- **To measure or attribute a slowdown:** use [bb-plugin-performance](.agents/skills/bb-plugin-performance/SKILL.md).

## Agent orchestration

- Build agent orchestration from bb primitives: CLI-managed subthreads, messages, waits and cleanup. Put workflows, prompts and decision points in agent instructions or skills, so the agent can adapt the steps.
- Use small scripts or CLI commands for repetitive setup, arguments and formatting. Keep them composable, with explicit inputs, results and thread identities.
- Leave planning, branching and recovery to the agent. Add a custom orchestration tool only for a concrete capability the primitives can't provide reliably, and keep it narrow.

## Where work goes

- Extend an existing plugin when one fits. Get the user's explicit approval before creating a new one.
- **Themes, styling and bb's own UI:** `plugins/monokai`. **Left sidebar:** `plugins/gtd-sidebar`. **Composer:** `plugins/t3-composer`. **Git, PRs and reviews:** `plugins/source-control`. **Linear:** `plugins/linear-agent`. **Anything without a better home:** `plugins/kitchen-sink`.
- The [feature map](.agents/skills/verify-bb-plugins/features/README.md) lists what the plugins do.

## Catalogs

- `marketplace.json` is the public catalog `bb marketplace add` reads. `.bb/plugins.json` is the index `bb plugin install --plugin` reads. One can't stand in for the other.
- **When you add, rename or remove a catalog plugin:** update both files in the same change. Every `marketplace.json` `id` needs a `.bb/plugins.json` entry `{ "name", "source": "./plugins/<id>" }`.
- Leave unpublished personal plugins out of `marketplace.json`. `.bb/plugins.json` may list them.

## Test bb

A bare `bb` command targets the user's live bb. Check plugin changes, Monokai included, on the one shared test bb, and follow [verify-bb-plugins](.agents/skills/verify-bb-plugins/SKILL.md) to reserve, drive and release it.

- Never start a second instance, fall back to live, or take over another thread's reservation. If the test bb is busy, finish the offline work first.
- Release it after every run, failed runs included.
- GitHub writes from the test bb are real. Don't post, push or merge there, change accounts, or copy tokens without the user's explicit authorization.
- Drive the changed user flow in the browser when rendering or host integration matters. A check against live doesn't verify a change.
- **For SDK tests:** use `@get-bb/plugin-sdk/testing`, `/testing/app` or `/testing/host`, and the `bb-plugin-authoring` skill's `references/testing.md`.
- **Captain threads:** coding, unit tests and reviews run in parallel. The bb Captain lets one crew thread at a time use the test bb, reviewers included. It keeps the waiting order in its notes and resumes the next thread on release. A crew thread tells its Captain when it is blocked on the test bb and when it has released it.

## Landing and live

Live gets a change only after it lands on `origin/main`.

**Before handoff:** pass the checks and the affected flow on the test bb. Leave live alone. Say whether the work is committed, and report the test bb's results and differences from live.

**After the change lands,** update live without asking again. Crew threads stop at handoff, and their Captain does this part with its `captain-ship` skill.

1. In `~/git/bb-plugins`, fetch and run `git merge --ff-only origin/main`. If someone's uncommitted edits block it, leave them alone and report the plugin as not reloaded. If the merge changed `bun.lock` or a `package.json`, run `bun install` there.
2. Run `git status --porcelain -- plugins/<id> packages package.json bun.lock` there. If it lists anything, a reload would put work that hasn't landed on live. Leave the edits alone, don't reload, and report the files that block it.
3. Confirm that bare `bb` reaches live and that `bb plugin source <id>` shows the path in that checkout. If it doesn't, reinstall the plugin from that path.
4. Run `touch` on the plugin's `bb.app` entry, named in its `package.json`, in two cases. Otherwise bb may serve the old or a heavier bundle.
   - The change is under `packages/`: do this for every plugin that imports the changed package.
   - The plugin's app imports zod: this makes bb's server rebuild it with the host's zod instead of a 190 KB private copy.
5. Run `bb plugin reload <id>`. Confirm that the plugin is running and its build contains the change. For zod, `runtimeSlots` in `dist/app.meta.json` lists `zod`.

- **New plugin:** run `bb plugin install <path>` from that checkout.
- **Plugin the user asked to delete:** run `bb plugin remove <id>`, which also deletes its settings, secrets and schedules. Name it in the handoff. Ask first if the user's request didn't cover that plugin.
- Never leave a dev watcher running on live.
- **In the reply:** show one GenUI `Plugins` block for every plugin installed, reloaded, removed or not reloaded. Give each `not-reloaded` item a `note` with the reason. Outside bb, write a `Plugin Reloaded` heading with one bullet per plugin.

  ```ui
  Card("Plugin Reloaded", [Plugins([{id: "source-control", action: "reloaded"}, {id: "genui", action: "not-reloaded", note: "Another thread's unlanded edits are in its folder."}])])
  ```
