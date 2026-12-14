# bb-plugins

## Dev Commands

- Run `bb plugin dev <test-plugin-path>` against the separate test instance described under Environment; reuse a watcher only when its instance and source path match this task.
- Lint: `bunx oxlint --fix --format=agent`
- Formatting: `bunx oxfmt`.

## Dev Preferences

- Author plugins directly against `@get-bb/plugin-sdk`: `defineRpcContract` + `bb.rpc.register`, `cliCommand`/`defineCli` + `bb.cli.register`, `bb.agents.registerTool`, and `useRpc` with TanStack Query in the app. Read `plugins/source-control` for the reference layout. Workspace packages under `packages/` export source, never `dist/`.
- If something can be done through bb-plugin, do it through bb-plugin. When the SDK has no slot or prop for it, a DOM hack that follows [DOM hacks](#dom-hacks) is allowed without asking; flag any other hacky approach to the user for approval first.
- If an implementation is ONLY possible through modification of bb's core app, flag to the user for approval first. DO NOT start work on bb core app without explicit approval.
- UI components: import every shared UI component, hook, and helper directly from `@bb-plugins/ui/*` (for example `@bb-plugins/ui/button`, `@bb-plugins/ui/dialog`, `@bb-plugins/ui/select`, `@bb-plugins/ui/surface`, `@bb-plugins/ui/lib/portal-scope`, `@bb-plugins/ui/lib/native-shell`, `@bb-plugins/ui/hooks/use-compact-viewport`) instead of vendoring copies into a plugin's `components/ui/`. `packages/ui/package.json` declares `bb.pluginTailwindContent` (`src/**/*.{ts,tsx}`), and root `postinstall` / `bun run build` (`bun scripts/link-ui-package.ts`) symlinks `@bb-plugins/ui` into each consuming plugin's `node_modules` so `bb plugin build` scans `packages/ui/src` and scopes its Tailwind utilities automatically (run `bun install` or `bun scripts/link-ui-package.ts` in a checkout before reloading live plugins). Private plugins declare `@bb-plugins/ui` in `devDependencies`; published plugins declare it in `dependencies` and `bundledDependencies`. When `@bb-plugins/ui` lacks a component, add it to `packages/ui/src/` (starting from bb's or shadcn's version restyled to match the kit), export it from `packages/ui/package.json`, and list any new Radix/third-party primitive as an optional peer dependency.
- Before adding, composing, or restyling shadcn components, read [shadcn](.agents/skills/shadcn/SKILL.md). Where it differs from the bullet above, such as which registry to add from, this file wins.
- `scripts/style-contract.test.ts` fails on new style drift (hand-picked edges, raw colors, local primitive copies, CSS selecting bb's DOM by Tailwind class) and names the fix. After removing drift, run `bun scripts/style-contract.ts --update plugins/<id>`.
- Code diffs, syntax highlighting: https://diffs.com
- **Touch targets:** give every control a phone user taps (compact `max-md` or `pointer: coarse` layouts) a hit area of at least 44×44 CSS px, Apple's HIG minimum (44 pt is 44 CSS px on iPhone). The glyph may stay smaller when padding brings the target to 44px. Size the row or bar that holds the control to fit it, with padding between a filled control and a divider. Pulling content back with `translate` or negative margins hides the overflow instead of fixing it.
- Prefer to use an existing color palette from `/plugins/monokai` theme. If a new color is needed, it should be added to the theme before being used. This is so that when we update the theme, the color change is applied to all plugins that use it.
- Always check whether the SDK provides an API that can be used to achieve the desired functionality before handrolling our own solution.
- Before adding or changing an agent tool, or reviewing its description, read and follow [tool-descriptions](.agents/skills/tool-descriptions/SKILL.md).
- Keep agent-facing text (thread instructions, prompts, tool descriptions) in `<plugin>/instructions/` and read it with `instructionFiles` from `@bb-plugins/instructions`. Tool descriptions go in `instructions/tools/<tool>.md`, with an optional `<tool>.instructions.md` thread snippet. Agent Instructions → Plugin prompts edits these files, so do not inline agent text in code.

## Learning more about Effect

This repository uses the Effect Typescript library.

Before writing any Effect code, first read `node_modules/effect/AGENTS.md`
**completely**, and follow the links in the file when required.

If you need to learn more about particular Effect apis and concepts that the
guide doesn't cover, search through the source code in `node_modules/effect/src`.

Plugin server entries bind Effect to the Plugin SDK only through `makePluginRuntime` from `@bb-plugins/effect-bridge`; read `packages/effect-bridge/src/effect-bridge.ts` before wiring a runtime. Host entries and modules the app bundle imports stay Effect-free.

## Local-first plugin design

Design plugins to remain useful across slow, intermittent, and independently failing connections.

- **Topology:** Identify the UI client, BB server, and checkout host separately. Account for a desktop with a local server, Personal Mac connected to a remote BB server with its checkout on either machine, and BB mobile connected to a remote server and a separate checkout host. A phone has no assumed checkout or CLI; a server connection does not establish checkout-host availability.
- **Platforms:** Support macOS and Ubuntu for server and host code, including mixed-OS connections. Detect the platform and required tools where each operation executes. Use portable runtime and path APIs; handle platform-specific CLI flags, tool locations, filesystem case sensitivity, and permissions explicitly. Keep macOS-only integrations optional with a usable Ubuntu path.
- **First render:** Always prefer opening and rendering pages immediately while data loads asynchronously. Show available local or cached data immediately; for missing data, reserve the content's expected space with a placeholder and shimmer to prevent layout shift, then replace it as data becomes ready. Refresh in the background. Label stale, offline, pending, and failed states accurately. Keep usable data visible through reconnects; a cache miss should load only the requested resource.
- **Scoped work:** Route reads and commands to the resource's owning host and checkout through the SDK. Resolve known identities directly. Keep fleet-wide discovery off the interaction's critical path and expose independent results as they arrive.
- **Failure isolation:** An unrelated slow repository, sleeping laptop, or disconnected host must not block available content or actions. Bound request deadlines, concurrency, and retries; coalesce shared reads, cancel obsolete work where supported, and reject late results for superseded selections.
- **Connection lifecycle:** Gate polling by surface visibility and connection state. Stop repeated discovery for missing resources, offer explicit retry, and reconcile after reconnect. Retry writes only when their semantics make repetition safe.
- **Consistency:** Share canonical, revision-aware data between cards, lists, and detail views. Preserve authoritative ownership of writes and show pending or failed outcomes; cached state alone must not imply a successful write or completed review.
- **Verification:** Verify relevant server and checkout-host behavior on both macOS and Ubuntu, including mixed-OS connections; report any untested platform. Exercise supported connection topologies with cold and warm caches, latency, disconnection, and reconnect. Assert that the selected resource becomes usable while an unrelated host stays pending, and that stale responses cannot replace newer data. Measure the complete user interaction and distinguish client-to-server latency from server-to-host work.

## Performance and resource use

Every enabled plugin shares BB's page, server, and host daemon, so plugin costs add up. Choose the implementation that keeps BB responsive and its CPU, memory, network, and disk use low while staying reliable. When the cheaper design would weaken correctness or failure recovery, keep reliability and state the tradeoff. To measure or attribute a slowdown, read [bb-plugin-performance](.agents/skills/bb-plugin-performance/SKILL.md).

These patterns slowed BB or were implicated in this repository's performance investigations. Check new and changed code for them:

- **Stylesheet weight:** BB matches every loaded plugin stylesheet against the whole document on each thread switch and panel toggle, so the cost is aggregate and no single sheet looks guilty. Use host UI components and utilities instead of re-emitting them, and keep generated, vendored, or copied files out of the plugin root, which the builder scans for Tailwind classes. Give every mount and portal root the plugin's named `data-bb-plugin` identity: BB 0.49+ serves the narrower stylesheet only when the built `app.js` has no unnamed `data-bb-plugin-root`, and `bb plugin build` warns when it finds one.
- **Universal-bucket selectors:** Blink tests a rule against every element on each style recalc when its rightmost compound has no class, id, tag, or attribute. Tailwind's `space-*` and `divide-*` (`> :not(:last-child)`) and selectors ending in `:is(…)` or `:not(…)` qualify, and every such rule in a loaded sheet costs this however few elements use it. Use `flex flex-col gap-*`, row borders such as `border-t first:border-t-0` or `[&>li+li]:border-t`, and selectors that end in a class, tag, or attribute.
- **Invisible surfaces:** A registered slot that renders `null` still mounts on every instance and keeps the plugin's stylesheet attached. Register visual slots for visible UI only.
- **Forced layout on mount:** Synchronous geometry reads such as `getBoundingClientRect` or `offsetHeight` during mount or navigation force pending style and layout. Take sizes from `ResizeObserver` entries, check cheap state before measuring, and batch reads before writes. Scope pointer and keyboard listeners to the component rather than the document.
- **Unstable identities:** Plugin bundles get no React Compiler. Rebuilding derived arrays, item objects, or handlers on each render re-renders every memoized child, as on a canvas re-rendering all cards per keystroke. Reuse unchanged item objects and pass stable callbacks across list and canvas item boundaries.
- **Remount churn:** Hidden UI torn down and recreated on each navigation repeats its mount cost. Mount on first activation and keep the instance, preserving shortcuts and focus return.
- **Fleet fan-out on a default path:** A tool or RPC that queries every host and waits for all of them runs at the slowest host's speed. Default to the calling thread's environment and host, matching canonical paths; make wider discovery an explicit argument. When fixing one caller, audit the other callers of the shared discovery helper.
- **Heavy payloads:** Inline media or large blobs in thread events, startup context, or turn input bloat BB's database and every reader that parses them. Pass files or attachment references, and parse large JSON once rather than on every poll.
- **Startup bundle weight:** Keep registration code small. BB 0.51+ splits dynamic imports into chunks and may prefetch them in the background. Measure actual transfers separately. Defer heavy editors and other optional features until their first use. After a production build, run `bun scripts/bundle-budget.ts` to check initial JavaScript (`app.js` plus `entryChunks`) and total JavaScript (including deferred chunks). Investigate growth before changing a limit in that script.
- **Private zod copy:** `bb plugin build` bundles a 190 KB zod into every app bundle that imports it. The build bb's server runs for a stale `dist` takes zod from the host instead. Before a live `bb plugin reload` of a plugin whose app imports zod, `touch` its app entry so the server rebuilds it, then confirm `runtimeSlots` in `dist/app.meta.json` lists `zod`.

## DOM hacks

A DOM hack changes or restyles DOM that bb rendered, such as adding an icon to a button whose slot takes only a label, or hiding a bb control with CSS. Use one only after checking that no SDK slot, prop, or component covers the need. State the hack and the bb DOM it depends on in the handoff.

- **Content script:** install it with `app.contentScripts.register`, never from a slot component, a `useData` hook, or module scope. bb mounts it once per window and keeps the plugin's stylesheet attached only while it runs. Read `plugins/source-control/src/app/pr-links.ts` for the reference layout.
- **Cleanup:** stop on the context's `signal` and return a disposer that disconnects observers and removes every node, attribute, and listener the script added.
- **Selectors:** anchor on bb's `data-*` attributes or roles, not on generated class names. Mark injected nodes with a plugin-prefixed `data-*` attribute so a pass can find and remove them.
- **Observer cost:** make at most one whole-document query, at mount. After that, inspect only each mutation record's target and added nodes, and observe the narrowest record types the hack needs. A timeline that streams text must not trigger document-wide work.
- **No forced layout:** read no geometry in a mutation callback. Batch any writes that need it into one animation frame.
- **Idempotent:** React may replace the decorated node's children at any render. A pass must leave one copy of the decoration however often it runs, and must not fight React by rewriting nodes React owns.
- **CSS first:** when a rule alone can do it, restyle with CSS and add no observer. Script is for what CSS cannot reach, such as picking an element by its text or adding a node.
- **CSS placement:** append one `<style>` from the content script, marked with a plugin-prefixed `data-*` attribute, and remove it in the disposer. Keep these rules out of the plugin's `app.css`, which is scoped to the plugin's own roots. Theme-wide restyling belongs in `/plugins/monokai`.
- **CSS selectors:** end every selector in a class, tag, or attribute, per Universal-bucket selectors above. Keep the rule count small, anchor `:has()` on a nearby element rather than a page-level ancestor, and use `!important` only where bb's own rule would otherwise win.
- **Accessibility:** hide decorative nodes with `aria-hidden` and leave the element's accessible name unchanged.
- **Verification:** test mount, a late-mounted target, a re-rendered target, and disposal. In the browser, confirm the decoration survives a thread switch and a plugin reload, and that disabling the plugin removes it.

## bb workarounds

Plugin code that compensates for a bb defect is registered in `workarounds.json`, so a bb upgrade can retire it. `scripts/workarounds.ts` documents the format; `scripts/workarounds.test.ts` fails on an unregistered or unbalanced marker.

- **When adding one:** add an entry with the defect, `verifiedOn` (the bb version), owned `files`, a `probe`, `afterRemoval` commands, and a `verify` step. Fence code in shared files with `workaround:<id> begin` / `workaround:<id> end` comment lines. A design choice, such as matching another app's motion, is not a workaround.
- **Probes:** `fixed` is a regex for a positive sign of bb's fix; `needed` is one for the defect. Leave either `null` rather than guess.
- **After a bb upgrade:** run `bun run workarounds check`. For each `fixed` entry, run `bun run workarounds remove <id>` and then its `verify` step. For `unknown` entries, run the `verify` step against bb without the workaround before removing it. Update `verifiedOn` for entries that are still needed.

## Resizable thread side-panel tabs

- Every UI in a Thread side-panel tab (`thread-panel`) must adapt continuously to its container's available width and height as the user resizes it. Use container-aware layouts; browser viewport breakpoints alone do not describe the panel's size.
- Keep primary controls reachable at narrow widths. Wrap or stack controls, let flex/grid children shrink, and give overflowing content an appropriate scroll region. Reserve horizontal scrolling for inherently wide content such as diffs or tables; keep panel controls within the available width. Preserve UI state and keyboard focus during resize.
- Verify the actual registered tab at narrow, intermediate, and wide widths and short and tall heights. Drag the divider in both directions and reopen a tab at its saved size. Check for clipped content, overlapping controls, unwanted outer scrolling, and resize-triggered state resets or remounts.

## Agent orchestration

- Prefer BB primitives, such as CLI-managed subthreads, messaging, waiting, and lifecycle cleanup, for agent orchestration. Describe workflows, prompts, and decision points in agent instructions or skills so the agent can compose and adapt the steps to the task.
- Use small scripts or CLI commands to package repetitive setup, argument construction, or result formatting when they reduce boilerplate and token usage. Keep these helpers composable and inspectable, with explicit inputs, results, and thread identities.
- Keep planning, branching, and recovery decisions in the agent-guided workflow. Add a custom orchestration tool only for a concrete capability the existing primitives cannot provide reliably; keep its responsibility narrow.

## Work -> Plugins Routing

- Prefer to group work into an existing relevant plugins. Obtain explicit approval before creating a new plugin.
- Styling, themes, bb UI: `/plugins/monokai`
- Left sidebar: `/plugins/gtd-sidebar`
- Misc. Catch-all: `/plugins/kitchen-sink`

## Catalogs

`marketplace.json` (repo root) is the public catalog `bb marketplace add` reads. `.bb/plugins.json` is the collection index `bb plugin install --plugin` reads. They are not interchangeable, and bb will not look for `marketplace.json` under `.bb/`.

When you add, rename, or remove a catalog plugin, update both files in the same change: every `marketplace.json` `id` needs a matching `.bb/plugins.json{ "name", "source": "./plugins/<id>" }`. Leave unpublished personal plugins out of `marketplace.json`. `.bb/plugins.json` may list those extras.

## Environment

- Bare `bb` commands normally target the user's live instance. Verify plugin changes on a separate test instance; reserve live plugin mutations for the final Handoff below.
- **Test instance (Linux with a systemd user manager):** from the checkout under test, run `bun scripts/test-instance.ts up --hours 1` when the first integration check needs a server. Run `bun scripts/test-instance.ts sync` before later checks, including follow-ups. If the service stopped, repeat `up` with the same lifetime to resume from saved data. Both are safe to repeat. [verify-bb-plugins](.agents/skills/verify-bb-plugins/SKILL.md) gives the launch steps. On macOS the script refuses, because the instance's processes would share the login Keychain: run it on a Linux host, and for iOS-app checks connect the Dev Mac (or its simulator) to that Linux instance.
  - **What it does:** launches this thread's own bb at live's version with its own data directory, ports, and copy of this checkout; copies the checkout with this task's changes; reloads the plugins whose source changed; and mirrors live's enabled plugins and settings. A plugin live loads from another checkout of this repository, such as `~/git/bb-plugins` when you work in a linked worktree, loads from this checkout's copy. Live is only read. The script header documents the layout and what is never copied.
  - Secret settings and live-service bindings are never mirrored. Provision test credentials by hand with the `secrets` skill.
  - **Threat model:** the instance must not accidentally read or write the user's real files and credentials. The server, its plugins, and the dependency install get an environment built from an allowlist, with HOME, XDG, temp, and package caches inside the instance and no provider directories or credentials, so host provider logins are not visible there. The instance roots, local plugin sources, and copied workspace directories must resolve inside the instance, and `.env` files are never copied. The server runs as its own systemd user unit, and `down` stops that unit and waits until its cgroup is empty before deleting anything. The caller's proxy settings never cross; a test that needs one sets `BB_TEST_PROXY` without credentials. Links or files planted inside an instance directory on purpose are out of scope.
  - **Routing:** open the `server` URL it prints in the test browser, and send test CLI calls through the `cli` wrapper it prints. That wrapper is the only CLI that may write.
  - **Exceptions:** it prints each remaining difference from live, such as a plugin not installed because its settings default to a real path, or a setting that holds a host id. Rebind one to a disposable resource when the change under test needs it. List the rest in the handoff, and do not claim exact parity.
  - **Lifetime:** keep each thread's data isolated through follow-ups. For a longer uninterrupted check, choose enough hours at launch. Close owned browsers after verification and let the service expire during waits. Run `down` only after shipping or dropping the work. An instance made by an older version of the script is never reused, stopped, or deleted by it: `up`, `sync`, and `down` keep its data and say where it is, so you can stop it and delete it yourself. `status` lists every instance with its owner and memory (about 1.5 GB each while running); `gc` removes stopped instances whose thread is archived.
- **Secrets:** when the change under test needs a credential, pass a test credential through the `secrets` skill. Never copy live tokens, sessions, or machine identities.
- **If the script cannot serve the task** (a source build of bb, or no packaged app at live's version): set the instance up by hand with bb's supported launcher flags, `bb-app --data-dir <dir> --server-port <port> --host-daemon-port <port>`, after reading the bb checkout's `docs/configuration.md` and `docs/debugging-and-qa.md`. Keep the script's guarantees: separate data directory, ports, and test-owned source and build output; configuration copied, never the live database; no write to live. `BB_SERVER_URL` must be the test server's API URL.

### Verification

Use BB's bundled `bb-plugin-authoring` skill and its `references/testing.md` for SDK tests and the live plugin loop.

To drive a plugin in this thread's test instance and capture browser proof, read [verify-bb-plugins](.agents/skills/verify-bb-plugins/SKILL.md). It launches the instance, health-checks it, and maps each plugin's entry points.

- Review UI and capture visual evidence in the test instance's web browser, not the desktop app. Enable the Monokai plugin, select the **bb Monokai** theme, and set appearance to **Dark** there. Confirm the rendered UI uses both before evaluating it.
- **UI font:** screenshots draw live's bb Monokai UI font (SF Pro), at desktop and phone widths alike. `bun scripts/ui-font.ts apply` sets it on the instance and installs SF Pro on a Linux host that lacks it; `bun scripts/ui-font.ts check --session <id>` must pass before any screenshot. Never capture evidence in a fallback font.
- Run focused tests with `@get-bb/plugin-sdk/testing`, `/testing/app`, or `/testing/host` for the affected contracts.
- Use `bb plugin dev` on the test-owned source when the affected plugin is not already watched on that test instance. Inspect its source, status, logs, or RPC with commands routed to the same test server.
- Confirm the test instance runs the intended plugin source and current task changes before exercising the flow; a successful check against the live plugin is not verification of the test build.
- Run `bun scripts/test-instance.ts sync` first, as [Environment](#environment) describes.
- Verify the changed user flow in a browser when rendering or host integration matters. Capture and inspect evidence, remove this run's test records, and close only its browser session.
- **If the result depends on sub-pixel sizes** (hairline borders, widths or insets that round at 3x): measure it with `bun scripts/webkit-shot.ts`, which renders the page in WebKit at a phone's size and pixel ratio. Headless Chrome computes a 0.5px border as 1px where WebKit computes one device pixel, so Chrome cannot show these differences.
  - A defect it shows is real in WebKit. A clean result is not proof for a phone: WebKitGTK is not iOS Safari, and the script header lists what it cannot show.
  - `backdrop-filter`, layer compositing, motion, and touch show in neither browser. Hand those off as "not verified on device", never as fixed.
- **If the change touches UI a phone renders** (compact `max-md` or `pointer-coarse` layouts, drawers, sheets, toasts, bottom bars): check each changed screen as a phone shows it with `bun scripts/phone-shot.ts`. Plain agent-browser screenshots have square corners, zero safe areas, and no touch, so they miss clipping a phone shows. The script's header documents usage.
  - Run `start <device> --session <id>` before interacting, then `shot --session <id> --out <path>` for each state, and `stop` when done.
  - On each screen, run `bun scripts/phone-layout.ts --session <id> --plugin <plugin-id>` and fix every issue it reports: controls spilling out of their row or flush against a divider, tap targets under 44 px, raw CSS color names, titles and labels that wrap to a second line (`wrap`), and text cut off with no ellipsis or fade (`clip`). Add `--all-wraps` to list every other wrapped text as `wrap?`, and truncate each one that is not paragraph text.
  - Inspect `<path>-framed.png` as a whole screen, not only the changed control. It passes when no content, border, or corner falls under the bezel, no label repeats across the title, tabs, and section headers, no control's fill reads as a stuck selection, and every per-row icon carries information.
  - Repeat with `start --no-insets`, which matches Android and an open keyboard.
- Use disposable test state and BB's own QA tooling. Stop only test resources that this task created.

For plugin UI performance investigations, read `.agents/skills/bb-plugin-performance/SKILL.md`.

### Handoff

After focused checks and the affected user flow pass on the separate test instance, promote only the validated task changes to live. Explicitly switch CLI routing back to the recorded live server and confirm its identity first.

If modifying an existing plugin:

- Run `bb plugin source <id>` and make sure bb is loading the plugin from the correct local path instead of NPM installation, etc. If it's not, reinstall the plugin using local path source.
- Reload without asking: once the checks above pass, run `bb plugin reload <id>` against the live bb and confirm it is running. Other agents' applied or uncommitted work in the live checkout is not a reason to wait or ask.
- **If the change is under `packages/`:** bb rebuilds a plugin's `dist/app.js` only when a file in that plugin's own folder is newer, so reloading serves the old bundle. Before reloading, `touch` the `bb.app` entry from `package.json` of every plugin that imports the changed package. Then confirm each `dist/app.css` or `dist/app.js` contains the change.
- **If another agent has uncommitted edits in the same plugin:** reload anyway when its typecheck and build pass with those edits. If they fail, wait for that agent's thread to go idle and reload then, as the global Version control instructions describe for a busy branch.
- If the plugin cannot be reloaded, explicitly state that it was not reloaded and explain the blocking reason to the user. Never silently skip the reload.
- Do not leave a development watcher targeting live; future edits belong in the test-instance loop.

If creating a new plugin:

- Run `bb plugin install [options] <source>` pointing at the user's live bb instance, without asking first.

If deleting a plugin the user asked to remove:

- Run `bb plugin remove <id>` on live in the same turn, without asking first, once its folder and catalog entries are gone. Removal deletes that plugin's settings, secrets, and schedules; name each removed plugin in the handoff.
- Ask first only when the user's request did not cover the plugin, such as one found unused during other work.

When communicating the handoff:

- Explicitly state whether your work has been committed or remains uncommitted.
- Report the test-instance identity, configuration differences, and verification separately from the final live install/reload.
- **If a plugin was installed, reloaded, or removed, or its reload was skipped:** show one GenUI `Plugins` block titled `Plugin Reloaded`, with one item per plugin. Pass only the id and the `action` you took; the block reads each plugin's name, source, and status from bb and marks a claim bb contradicts.

  ```ui
  Card("Plugin Reloaded", [Plugins([{id: "source-control", action: "reloaded"}, {id: "genui", action: "not-reloaded", note: "Type-check fails with another thread's edits; reload once that thread is idle."}])])
  ```

  - `action` is `installed`, `reloaded`, `removed`, or `not-reloaded`. Give every `not-reloaded` item a `note` with the blocking reason.
  - Outside BB, write a `Plugin Reloaded` heading with one bullet per plugin instead.

## Traps

- Do not point `BB_SERVER_URL` at the dev App port, point it the Server port.
