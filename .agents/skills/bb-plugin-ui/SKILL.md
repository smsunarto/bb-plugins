---
name: bb-plugin-ui
description: Rules for anything a bb plugin renders, covering shared components, colors, touch targets, loading states, side-panel tabs, rendering cost and DOM hacks. Use before adding, changing or styling plugin UI, and when reviewing it.
---

# Plugin UI

Read this before changing what a plugin renders. To check the result in a running bb, use [verify-bb-plugins](../verify-bb-plugins/SKILL.md).

**When the change restyles or adds to DOM that bb rendered**, also read [DOM hacks](references/dom-hacks.md).

## Components

- Import every shared component, hook and helper directly from `@bb-plugins/ui/*`, such as `@bb-plugins/ui/button` or `@bb-plugins/ui/lib/portal-scope`. Keep no copies in a plugin's `components/ui/`. The exports in `packages/ui/package.json` list what exists.
- **Dependency:** a private plugin declares `@bb-plugins/ui` in `devDependencies`. A published one declares it in `dependencies` and `bundledDependencies`.
- **If a component is missing:** add it to `packages/ui/src/`, starting from bb's or shadcn's version restyled to match the kit. Export it from `packages/ui/package.json`, and list any new Radix or other third-party primitive as an optional peer dependency.
- **Before adding, composing or restyling a shadcn component:** read [shadcn](../shadcn/SKILL.md). Where it differs from this section, such as which registry to add from, this section wins.
- **If Tailwind classes from `@bb-plugins/ui` are missing in a build:** run `bun install` or `bun scripts/link-ui-package.ts`. It links the package into each plugin's `node_modules`, where `bb plugin build` scans it.
- **Code and diffs:** use `@pierre/diffs`. The [diffs](../diffs/SKILL.md) skill has its API.

## Style

- **Colors:** use the palette in `plugins/monokai`. Add a new color to the theme before using it, so a theme change reaches every plugin.
- **Style drift:** `scripts/style-contract.test.ts` fails on hand-picked edges, raw colors, local copies of shared primitives, and CSS that selects bb's DOM by Tailwind class. It names the fix. After removing drift, run `bun scripts/style-contract.ts --update plugins/<id>`.
- **Touch targets:** give every control a phone user taps (compact `max-md` or `pointer: coarse` layouts) a hit area of at least 44×44 CSS px.
  - The glyph may be smaller when padding brings the target to 44px.
  - Size the row or bar to fit the control, with padding between a filled control and a divider.
  - Pulling content back with `translate` or negative margins hides the overflow instead of fixing it.

## Loading and stale data

- Open and render the page at once, and load data in the background. Show local or cached data immediately.
- **While data has not loaded:** reserve its space and shimmer with `Skeleton` from `@bb-plugins/ui/skeleton`. Never show an error, empty, false or assumed state. `mountUnanswered` in `packages/testing` tests this.
- **When a first read failed and is retried:** go back to the shimmer until it answers. `failedRead`, beside it, tests this.
- Label stale, offline, pending and failed states accurately.
- Keep usable data visible through a reconnect. A cache miss loads only the requested resource.

## Thread side-panel tabs

- Adapt a `thread-panel` tab continuously to its container's width and height as the user resizes it. Use container-aware layouts, because viewport breakpoints don't describe the panel's size.
- Keep primary controls reachable when narrow: wrap or stack them, let flex and grid children shrink, and give overflowing content its own scroll region.
- Scroll sideways only for wide content such as diffs and tables. Keep the panel's controls within its width.
- Preserve UI state and keyboard focus during a resize.

## Rendering cost

Every enabled plugin shares bb's page, so small costs add up. Each pattern below has slowed bb before. To measure or attribute a slowdown, use [bb-plugin-performance](../bb-plugin-performance/SKILL.md).

- **Stylesheet weight:** bb matches every loaded plugin stylesheet against the whole document on each thread switch and panel toggle.
  - Use host UI components and utilities instead of emitting them again.
  - Keep generated, vendored and copied files out of the plugin root, which the builder scans for Tailwind classes.
  - Give every mount and portal root the plugin's named `data-bb-plugin` identity. bb serves the narrower stylesheet only when the built `app.js` has no unnamed `data-bb-plugin-root`. `bb plugin build` warns when it finds one.
- **Universal-bucket selectors:** Blink tests a rule against every element when its rightmost compound has no class, id, tag or attribute. Tailwind's `space-*` and `divide-*`, and selectors ending in `:is(…)` or `:not(…)`, qualify. End selectors in a class, tag or attribute. Use `flex flex-col gap-*`, or row borders such as `border-t first:border-t-0`.
- **Invisible surfaces:** a registered slot that renders `null` still mounts everywhere and keeps the plugin's stylesheet attached. Register visual slots for visible UI only.
- **Forced layout on mount:** reads such as `getBoundingClientRect` or `offsetHeight` during mount or navigation force pending layout. Take sizes from `ResizeObserver` entries, check cheap state before measuring, and batch reads before writes. Scope pointer and keyboard listeners to the component.
- **Unstable identities:** plugin bundles get no React Compiler, so new arrays, objects or handlers on each render re-render every memoized child. Reuse unchanged item objects, and pass stable callbacks across list and canvas items.
- **Remount churn:** mount hidden UI on first use and keep the instance, preserving shortcuts and focus return. Recreating it on each navigation repeats its mount cost.
- **Startup bundle weight:** keep registration code small, and load heavy editors and optional features on first use.
  - After a production build, run `bun scripts/bundle-budget.ts` to check initial and total JavaScript. Investigate growth before changing a limit there.
  - bb may prefetch deferred chunks in the background, so measure actual transfers separately.
