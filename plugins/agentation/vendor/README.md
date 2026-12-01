# Vendored `agentation`

`agentation/` is npm `agentation@3.1.2` with `agentation.patch` applied to
the runtime bundles and their type declarations. Source maps are dropped; its
`LICENSE` (PolyForm Shield 1.0.0) travels with
the copy, as that licence requires of a modified redistribution.

## Why it is vendored rather than patched

Upstream gates React component detection on its own bundle's `NODE_ENV` and
recognises only React 18's fiber markers. bb bundles every plugin frontend as
production and mounts React 19, so the stock package disables inspection on a
page it could inspect. The patch keys the check on the host page instead and
adds React 19's `__reactContainer$` root marker.

The wrapper also accepts `active`, `onActiveChange`, and `hideLauncher` so bb's
sidebar footer can control feedback mode. External deactivation uses the
toolbar's existing cleanup, including leaving layout mode. Only the collapsed
floating launcher is hidden; expanded tools and annotation markers remain.
`getLauncherElement` resolves the host's current footer button for targeting
exclusion and keyboard focus restoration.

An Escape the toolbar handles is marked with `preventDefault` and
`stopPropagation` even without a `portalContainer`. Upstream does this only in
portal mode, so in bb the same Escape that exited feedback mode also closed the
page underneath (a Tasks detail view, or bb's `app.back` keybinding).

Upstream's reduced-motion rules miss the toolbar's 0.5 s spin-in and 0.4 s hide,
its badge and theme-icon springs, menu and layout-mode scale-ins, marker and
number rolls, and the looping MCP status pulses. The patch appends one
`reducedMotionCss` sheet to `shadowCss`, so it loads last in the toolbar's
shadow root and wins at equal specificity. It names upstream's hashed CSS-module
classes: after re-vendoring, check that each one still exists in `dist/`.

Bun applies `patchedDependencies` in this workspace only. bb builds a `git:`
install itself, after an `npm install` that knows nothing about that field — so
a registry dependency would ship unpatched, and the toolbar would silently lose
component detection for everyone who installs from a release tag. A `file:`
dependency is the one form both package managers resolve the same way.

## Re-vendoring a new upstream release

```sh
npm pack agentation@<version>            # or fetch the tarball another way
tar xf agentation-<version>.tgz
cd package && git apply ../agentation.patch   # rewrite the hunks if they moved
rm -f dist/*.map
```

Copy `package.json`, `LICENSE`, `README.md`, and `dist/` over `agentation/`,
refresh `agentation.patch` from the diff you actually applied, and run
`bun run --filter '@smsunarto/bb-plugin-agentation' build` before committing.
