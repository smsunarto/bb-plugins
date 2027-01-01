<div align="center">

# smsunarto's bb-plugins

**Plugins for [bb](https://github.com/get-bb/bb), the agent IDE — in one GitHub repository.**

![bb 0.40+](https://img.shields.io/badge/bb-0.40%2B-88C0D0?style=flat-square)
![Bun workspace](https://img.shields.io/badge/Bun-1.5.0-3FA266?style=flat-square)
![macOS · Linux](https://img.shields.io/badge/platform-macOS%20%C2%B7%20Linux-F1B467?style=flat-square)

</div>

<picture><img src="docs/media/hero.png" alt="A staged overview of bb with the Monokai palette, GTD Sidebar, Agent Proxy, Agentation, and GitHub Stack" width="100%" /></picture>

### Dev Productivity

<table>
<tr>
<td align="center" width="60"><picture><source media="(prefers-color-scheme: dark)" srcset="plugins/agentation/assets/logo-dark.svg" /><img src="plugins/agentation/assets/logo.svg" width="40" height="40" alt="" /></picture></td>
<td align="center"><a href="plugins/agentation/"><b>Agentation</b></a></td>
<td>Turns a click on any part of bb into a structured annotation an agent can act on.</td>
</tr>
</table>

### Utilities

<table>
<tr>
<td align="center" width="60"><picture><source media="(prefers-color-scheme: dark)" srcset="plugins/gtd-sidebar/assets/logo-dark.svg" /><img src="plugins/gtd-sidebar/assets/logo.svg" width="40" height="40" alt="" /></picture></td>
<td align="center"><a href="plugins/gtd-sidebar/"><b>GTD Sidebar</b></a></td>
<td>An action-oriented thread list with Next Action and Waiting sections. Forked from <a href="https://github.com/get-bb/bb/tree/main/examples/plugins/t3sidebar">bb's own example</a>.</td>
</tr>
</table>

### Themes

<table>
<tr>
<td align="center" width="60"><picture><source media="(prefers-color-scheme: dark)" srcset="plugins/monokai/assets/logo-dark.svg" /><img src="plugins/monokai/assets/logo.svg" width="40" height="40" alt="" /></picture></td>
<td align="center"><a href="plugins/monokai/"><b>bb Monokai</b></a></td>
<td>A dark Monokai-family palette for the whole app: one meaning per hue, a single text ladder, all 16 ANSI colors, and a matching diff viewer.</td>
</tr>
</table>

## Install

Add this repository as a marketplace once, then install by name:

```sh
bb marketplace add git:github.com/smsunarto/bb-plugins
bb plugin install gtd-sidebar
```

Adding a marketplace installs nothing — it caches the catalog, so these plugins
become findable by name in `bb plugin search` and in bb's plugin browser. `<id>`
is `agentation`, `gtd-sidebar`, or `monokai`; if another
marketplace you have added publishes the same name, spell it
`gtd-sidebar@smsunarto`.

Every plugin ships as a git tag, and the catalog entry carries its release line.
bb resolves the newest `<id>/vX.Y.Z` tag, clones it, installs the plugin's
runtime dependencies, and builds both bundles against your bb — a plugin is
never shipped prebuilt, so it always matches the host it runs on. `bb plugin
update <id>` follows the same line.

## Build from source

This is the route for unreleased work. It puts each plugin in as a **local path source**, so bb reads the files in place: edit, rebuild, reload — no reinstall.

```sh
git clone https://github.com/smsunarto/bb-plugins
cd bb-plugins
bun install                              # one hoisted node_modules at the repo root
bunx --no-install vp run build           # bb plugin build for every plugin
bb plugin install ./plugins/<id>         # from the repo root
```

## Run workspace checks

Use Node 24.11+ and the Bun version in `package.json`. Run `bun install --frozen-lockfile`
to install Vite+, prune stale dependencies, and restore the UI links BB scans for Tailwind.
Use `bunx --no-install vp` wherever the examples say `vp` if you have no global CLI.

```sh
vp check                                  # format, lint, and type checking
vp run knip                               # unused files and unresolved imports
vp run check                              # static checks plus all tests
vp run test:cached                        # reuse successful, isolated library tests
vp run check:affected                     # branch, working tree, and dependents
vp run check:affected --base origin/main --head HEAD
vp test run plugins/genui/src/core/components/evidence/acceptance.test.ts
vp test run --project genui
vp run --filter ./plugins/genui build
vp run package:check                      # pack and inspect publishable plugins locally
```

Import test helpers from `vite-plus/test`. Each workspace uses the shared
[project configuration](vite.package.config.ts). The BB SDK isolates temp
directories and Git configuration for each test run. Tests named
`*.desktop.test.ts` (mouse), `*.phone.test.ts` (touchscreen) or
`*.browser.test.ts` (both) run inside Chromium with Vitest
[Browser Mode](vite.browser.config.ts), from the repository root only. Install it
once with `bunx playwright-core install --only-shell chromium`.
Run `vp test run --maxWorkers=2` on a busy machine. Builds and some tests need the BB CLI.

Vite+ runs staged lint and format checks. React Doctor remains advisory and
downloads on the first run. The pre-push hook follows local dependencies
from the pushed revisions. Deleting a workspace input, changing a manifest or
pushing an unknown range widens the check to the full repository.

Repository documentation keeps the root checks without adding plugin checks.
This covers top-level Markdown, the plugin and package indexes, Markdown in
`docs/` and `.agents/skills/`, and the README's hero image. A mixed push still
checks the affected workspaces and their dependents. Markdown inside a workspace
can be a runtime input, such as a plugin's instructions.
`vp run check:affected` also checks formatting on edited repository Markdown.

Pin shared versions in the root Bun catalog. The two editors use different
major versions of Tiptap and keep those ranges local. Libraries under `packages/`
export source directly. Extend [the library TypeScript config](packages/tsconfig.base.json)
for erasable syntax. Use explicit subpaths for separate entry points.
Declare local dependencies with `workspace:*`. A plugin may import another
plugin only in tests. Declare it in `devDependencies` as in
[GTD Sidebar](plugins/gtd-sidebar/package.json). These edges affect checks
but never cause runtime reloads. Vite+ schedules BB builds after the UI links
are in place. BB's watcher can overwrite `dist/` and source maps embed
checkout paths, so bundles are rebuilt locally.

## Develop a plugin

Use BB's own build-and-reload loop for the plugin you are changing:

```sh
bb plugin install ./plugins/monokai
bb plugin dev ./plugins/monokai
```

The watcher targets the running BB selected by the CLI. It rebuilds and reloads the plugin on save.
Use `bb plugin source monokai`, `bb plugin list`, and `bb plugin logs monokai` to inspect it.
Run focused tests with BB's SDK testing harnesses, then verify the changed user flow in the app.
For Captain prompt changes, [run the behavioral eval](scripts/captain-eval/README.md) to check actions, approvals, and user-visible replies.

For changes to the advisor's instructions, [run its benchmark](scripts/advisor-eval/README.md) to check that it finds planted faults and approves sound work.

## Shared UI controls

Shared controls live in `packages/ui`: buttons, inputs, textareas, class merging,
and hover motion. Plugins import them directly from `@bb-plugins/ui/*`. Compact sizing,
native focus, and repository border styles remain explicit variants.
Their CSS ships with the components so BB builds do not depend on Tailwind scanning
hoisted package sources. Selectors carry a content fingerprint to isolate different
released versions. After editing control CSS, run `bun scripts/shared-ui-styles.ts`.
CI checks the fingerprint and each consumer's built CSS.

Release Please tracks plugin paths. A shared UI change must include a change under
every published plugin that uses it and release those plugins together: agentation, devin,
gtd-sidebar, and monokai. Private plugins use the same rebuild step when installed from source.

## Test another BB build

Use BB's own launcher from the BB checkout, following its `docs/debugging-and-qa.md`:

```sh
cd ~/git/bb
scripts/bb-dev-app current
scripts/bb-dev-app status
eval "$(scripts/bb-dev-app env)"
pnpm bb:dev plugin install /absolute/path/to/bb-plugins/plugins/monokai
pnpm bb:dev plugin dev /absolute/path/to/bb-plugins/plugins/monokai
```

The launcher reports the build's URLs, data directory, and logs. Point `BB_SERVER_URL` at
its Server port, never the App port. Use `scripts/bb-dev-app stop` when finished.
This repository does not manage BB checkouts, ports, or server processes.

## Amp orbs

Fresh orbs run `.agents/setup`: it installs missing native-build prerequisites,
uses the Bun version in `package.json` and Node 24.11+, installs the latest BB CLI,
checks its native modules, and installs the frozen workspace lockfile. Repeated
runs reuse installed tools and dependencies. If the registry is unavailable,
setup keeps an already installed BB release; a fresh install requires network access.

`.agents/resume` only checks the installed tools and dependencies; it does not
install packages, authenticate, or start a BB instance. No secrets are required
for setup, builds, or local unit tests. For integration work, create a separate
test instance and reproduce the live configuration as described in `AGENTS.md`.
Configure provider credentials privately only when the affected flow needs them.

Run `.agents/setup` to repair an incomplete orb. To apply lifecycle changes to
future orbs, publish them to the Amp project's default branch.
