# bb Monokai

- `CONTRACT.md` owns palette policy. BB's agent stream owns Markdown presentation. Docs and Canvas adapt the stream's rules, including theme overrides, rather than maintaining separate reading styles.
- `themes/bb-monokai.css` is the template: edit its selector rules by hand, but never the block between the `@monokai-tokens` markers, which `bun run generate:theme` rewrites from `scripts/generate-theme.ts`. Do not edit `themes/bb-monokai-code.json` by hand.
- Review the palette, shadow DOM, and host selectors on the shared test bb, as the root `AGENTS.md` describes.
- Code theme tokens are inline styles in a shadow root. CSS cannot set them. The theme is dark only. Light stays on `pierre-light`.
- `CONTRACT.md` and the vendored rules are checked in; normal builds need no external checkout. `sync:code-theme --source <editor-theme-directory>` imports rules from an explicit source. `check:code-theme --source <editor-theme-directory>` reports drift without writing. CI runs neither.
- An unmapped hex stops the sync. Amend `CONTRACT.md` and the palette first. When importing palette changes, copy and review upstream contract updates explicitly; rule syncing does not update this snapshot.
- The generator owns palette policy. The template owns bb selector mechanics.
- Do not put rendered hexes in the template. Do not add a second palette registry.
- CSS comments are excluded. They document foreign upstream defaults.

## Diff header adapter

- `app/diff-header.ts` decorates BB's native Git headers through a content script. The public diff renderer slot owns only the body.
- Private contracts: the secondary panel's `thread-detail-secondary-panel` id prefix, the compact shelf's `data-testid="secondary-panel-shelf"`, the header's collapse-button structure, DOM `__reactFiber$` and `__reactProps$`, and the header `model` props (`path`, `label`, `changeKind`). Split panes suffix the panel id with a pane id, and the resize handle `#thread-detail-secondary-panel-handle` shares the prefix. `app/diff-header.css` repeats the `PANEL` scope from `diff-header.ts`, so change both together. Select the fiber by committed DOM props identity. A mounted row can have a stale parent return chain, so do not walk to the root to determine currency. Traversal is bounded and skips unknown models. Recheck these contracts after BB upgrades.
- Observe each filename once. Batch overflow reads before attribute writes, and ignore mutations outside headers. `test/diff-header.browser.ts` checks that page-wide mutations do not cause repeated header scans or layout reads. No script or CI job runs it. Run it by hand, as its header comment describes, after changing the observer or the tags.
- Style the diff shell through the tags the adapter sets: `data-monokai-diff-header` (the header row), `data-monokai-diff-shell` (its `.bg-background` wrapper), `data-monokai-diff-card` (a sticky card that holds bb's `.h-0` sentinel), and `data-monokai-diff-panel` (a secondary panel or shelf that shows `[data-testid="git-diff-toolbar-layout"]` or `[data-monokai-diff-surface]`). Any `:has()` rule makes each streamed DOM change re-check its subjects. `theme-contract.test.ts` rejects `:has()` in the theme and `diff-header.css`.
- Use Pierre's exported sprite for change-kind artwork and existing theme colors. Remove owned icons on theme deselection and disposal. Hide Open in Editor only in the secondary panel via its accessible label.

## Terminal adapter

- `app/terminal-appearance.ts` is the plugin-only bridge for BB releases that hardcode xterm typography. It reads the theme tokens, never a second font or color registry.
- The theme sets BB's own `--font-terminal` to `var(--terminal-font-family)`. BB reads it when it creates a terminal and resets the family to it on every theme change, so both tokens must name the same stack.
- The adapter is inert when the host already renders the `--terminal-*` typography tokens. After detecting matching host-owned typography, it bypasses further private traversal, fitting, refresh, and restore registration for that terminal.
- Private contracts: a DOM `__reactFiber$` attachment, React hook refs, xterm `_addonManager._addons[].instance`, and BB's `document.fonts` `loadingdone` listener. Find the terminal by exact `element` identity, and FitAddon by `_terminal` identity plus its `fit` and `proposeDimensions` methods. Do not depend on component names or hook indexes. FitAddon resizes only xterm. BB 0.45 sends the PTY its size only from its own fit, so the adapter dispatches one synthetic `loadingdone` after a reconcile or disposal that changes typography. Without that listener, the PTY keeps its old size until the next pane resize.
- Bound every traversal. Skip unrecognized terminals. Use xterm's public options and the existing FitAddon to resize. Restore only owned values on theme deselection, plugin reload, and disposal.
- The adapter tags each terminal's `.bg-sidebar.p-2` grandparent with `data-monokai-terminal-surface` for the theme's padding rule, whether or not the host owns typography. Verify it against an unmodified BB release before reloading live Monokai.

## Panel tab glide

- `app/panel-tab-glide.ts` slides the right panel's active highlight after a tap, click, or swipe in bb's tab pager, under any palette. bb shows the pager instead of the toolbar whenever the window is 767px wide or narrower, mouse or touch, so do not treat it as phone-only. Keyboard switches, new tabs, closed tabs, and reduced motion stay instant.
- **One size:** the highlight never changes width or shape in flight. It glides only between tabs of one size, such as two pinned circles or two chips of one width, and only translates. A switch between sizes, such as a circle and a chip, is instant. A highlight stretching between sizes read as the tab expanding (BBP-49).
- **Desktop toolbar:** `[data-sidebar-split-tab-group]` always switches instantly. Its icon and labeled tabs differ in width, and bb swaps the content on the click's frame.
- bb steps the pager's chip row with an inline `translateX`, sometimes a frame after the switch. The script slides the row from its old inline style, and a step during a flight retargets it.
- The highlight is the pager's last child, a `span`, so the theme's `[mobile-panel-tab-pager] > div:first-child` rules keep matching the pinned views. Prepending it resized the pinned circles and made bb re-measure the pager.
- Private contracts: `mobile-panel-tab-pager`, `mobile-panel-tab-viewport`, its row's inline `transform`, each chip wrapper's inline `visibility`, and `[data-tab-pill] > button[aria-pressed]` flipped in place. `test/panel-tab-glide.test.ts` covers them; recheck in a browser after bb upgrades.

## Toast tags

- `app/toast-tags.ts` tags bb's toasts for the theme's single-row layouts; bb gives plugins no layout option. Archive confirmations get `data-monokai-archive-toast`. Any other toast with one action and no description gets `data-monokai-toast-row` (`plain` for bb's Info icon, else `tone`), and its elements get `data-monokai-toast-part`. The theme has one flat rule per part.
- Sonner can measure a toast with a cut title before the tag lands and keep the taller height. In an expanded phone stack, older toasts then sit about 46px lower than they need to.
- Private contracts: `.bb-app-toast`, the `app-toast-title` and `app-toast-description` test ids, "Show more" as the element after the title, the dismiss button's label, and the leading icon as the toast's first `[data-icon]`, `Info` for a plain message. `packages/testing/src/bb-toast.ts` holds bb's markup, outside the plugin root so its classes stay out of `dist/app.css`. `test/toast-row.test.ts` fails when the bb installed on this machine drops one of these hooks (skipped where bb is absent, as on CI).

## Plugin page marker

- `app/plugin-page-marker.ts` sets `data-monokai-plugin-page` on bb's `[data-app-content-shell]` while it holds a `[data-testid="plugin-panel-body"]`. bb marks no route on the page, and a plugin page's wrappers clip it above the shell's home-indicator padding.
- On a phone the theme moves the shell's bottom padding onto the page body and publishes it as `--plugin-page-bottom-inset`. A page opts in by pulling its root into that padding with a matching negative margin and padding its own scroll end; a page that does not still clears the indicator.
- The script observes only at the theme's compact width, `(max-width: 767px)`, and starts or stops when the window crosses it with a page open.
- Route sidebars (Settings, Plugins, Skills, a plugin's nav panel) reserve the home indicator once, with their column's own end padding, and publish `--sidebar-list-bottom-inset: 0px`. A plugin sidebar that scrolls its own list fills the column's content box, which already ends above the strip. `test/panel-chat.test.ts` checks the last row's position in Chromium.
- Private contracts: `[data-app-content-shell]`, `[data-testid="plugin-panel-body"]`, and bb's `--bb-content-bottom-inset` on the shell. `test/plugin-page-marker.test.ts` covers mount, navigation, and disposal; recheck in a browser at phone size after bb upgrades.

## Phone right panel chats

- `app/plugin-page-marker.ts` also sets `data-monokai-panel-chat` on `[data-testid="secondary-panel-shelf"]` while its open tab is a chat: any `[data-thread-window]`, or a tab named in `PANEL_CHAT`. Add a new chat tab there when it can show without a conversation, or its panel changes color as the conversation loads. A conversation in a `<dialog>`, such as Source Control's Ask box over its Review tab, does not count, open or closed. Any other conversation does, so a tab that shows one beside other content needs an exclusion.
- While marked, the theme draws the panel like the main chat: `--background` from the status bar to the bottom edge, the page's card fills above the composer, and the composer at the main chat's height. The panel keeps bb's bottom padding, which follows the keyboard (`--bb-safe-area-bottom`); every other tab runs under the home indicator and reads `--bb-panel-bottom-inset`, which does not.
- `test/panel-chat.test.ts` compares both chats in Chromium with bb's layout and stacking copied into the fixture; recheck in a browser at phone size after bb upgrades.

## Phone footer column

- On phones the theme stacks bb's sidebar footer icons in the nav rail. Usage Bar's reset chip is wider than an icon, so the column leaves out its first word and gives it a 44px tile. The chip, and the `--usage-bar-*` properties the column sets, belong to `plugins/usage-bar/src/app/reset-chip.tsx` and `footer-text.ts`. `plugins/usage-bar/test/footer-text.test.tsx` checks the tile against this theme in Chromium.

## Palette-independent files

- `app/ui-font-bridge.ts` writes `--bb-monokai-ui-font` on `<html>`. Only the theme's `--font-sans` reads it, so the UI font setting does nothing under another palette.
- `app/panel-new-tab.ts`, run from the thread marker, makes a toggle-open of a thread's right panel land on a new tab, as bb's New thread screen does. Its `panel-new-tab` content script records clicks on bb's `button[aria-label^="Show right panel"]` and presses of the shortcut in its `aria-keyshortcuts`; only an open right after one is redirected, so controls that open a specific tab keep it. The hook selects an open new tab through the SDK, or asks the content script to press bb's `button[data-panel-new-tab]` inside `[id^="thread-detail-secondary-panel"]` (desktop) or `[data-testid="secondary-panel-shelf"]` (under 768px). These selectors are private contracts. `test/panel-new-tab.test.ts` covers the transitions, the shortcut matcher, and the press.
- The `bb-dom-styles` content script appends one `<style>` that restyles bb's DOM under every palette: `app/frame-border.ts` hides bb's framed main-frame edge (`[data-framed] [data-sidebar="inset-edge"]`) and title-bar seam (`[data-framed] [data-sidebar="inset"]::after`) and clears bb's 1px border reservations on `[data-sidebar="inset"]` and `aside[data-surface-tone="sidebar"]::before`, `app/search-fields.ts` draws bb's search fields as the shadcn Input (t3-composer's model search opts out by its `data-t3-model-search` marker), `app/new-tab-launcher.ts` centres the new tab's Actions as hairline cards and hides its Actions header, reorder handles, and Recent list. Each module's header comment maps the private bb DOM it selects; recheck them in a browser after bb upgrades.
