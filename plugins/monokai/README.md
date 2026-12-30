<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg" />
  <img src="assets/logo.svg" width="72" height="72" alt="" />
</picture>

# bb Monokai

**A dark Monokai palette for bb, terminal included.**

![bb 0.42+](https://img.shields.io/badge/bb-0.42%2B-88C0D0?style=flat-square)
![platform: any](https://img.shields.io/badge/platform-any-3FA266?style=flat-square)
![dark only](https://img.shields.io/badge/appearance-dark%20only-E3E3DD?style=flat-square)

</div>

<picture><img src="docs/media/hero.png" alt="bb Monokai applied across bb — sidebar, thread, syntax highlighting, and the GitHub Stack panel" width="100%" /></picture>

bb draws itself from CSS custom properties, so a theme is just a stylesheet.
This plugin adds one: **bb Monokai**, a dark palette built on a five-step
grounds ramp, a single off-white text ladder, and one accent that always means
_interactive_.

It reaches past the app chrome: the terminal, the diff viewer, the file tree's
git-status column, inline code, and the syntax tokens inside diffs and file
previews all draw from the same palette rather than keeping bb's defaults.

## Install

**From the marketplace** — add this repository once, then install by name:

```sh
bb marketplace add git:github.com/smsunarto/bb-plugins
bb plugin install monokai
bb theme set plugin:monokai:bb-monokai
```

bb resolves the newest `monokai/vX.Y.Z` tag and builds the plugin from it against
your bb, so the bundle always matches the host it runs on. `bb plugin update
monokai` follows the same release line. If another marketplace you have added
publishes a `monokai`, spell it `monokai@smsunarto`.

**From source** — clone the repo and install the plugin as a local path
source. This is also how you install a change that is not released yet:

```sh
git clone https://github.com/smsunarto/bb-plugins.git
cd bb-plugins
bun install
bun run --filter '@smsunarto/bb-plugin-monokai' build
bb plugin install ./plugins/monokai
bb theme set plugin:monokai:bb-monokai
```

The source path needs Bun and the `bb` CLI. It installs the plugin as a **local
path source**, so bb reads the files in place: edit, rebuild, reload, with no
reinstall.

## Usage

Installing the plugin only adds the palette. The `bb theme set` line above is
what selects it. You can also switch in bb under
**Settings → Appearance → Palette**.

Disabling or removing the plugin returns bb to the default palette.

Choose **Inter (Default)** or **SF Pro** under **Settings → bb Monokai → UI
font**. While bb Monokai is the selected palette, the choice applies to the
full interface at desktop and mobile widths. Code, diff bodies, and the
terminal keep the Berkeley Mono stack. Git diff and smart-embed headers,
including their file paths, use the selected UI font. The terminal uses
BerkeleyMono Nerd Font Mono at size 13 with 1.4 line height and a #181818
background, matching the Ghostty cursor-monokai setup. A plugin content script
applies these settings to existing and new xterm terminals, including the
WebGL renderer, without a BB core update. It restores the previous typography
when Monokai is deselected or unloaded. Each time it changes or restores a
terminal's typography, it has bb resend the terminal size to the shell, so
full-screen programs reflow without a pane resize. The adapter uses guarded
React-ref and xterm-addon discovery. If a future BB version changes those
private attachments, it leaves the terminal untouched.

The in-app notification center now uses the same Monokai surfaces and states as
the rest of bb, including its selected row, controls, dividers, and desktop
card. Transient toasts use compact shadcn-style cards on mobile and desktop:
a subtle border, quiet icons, a filled action button, and an inline dismiss
button. Desktop toasts sit at the top center of the focused conversation.
A toast with one action and no description keeps its title and action on one row.
Archive confirmations use a single-row card with title, Undo, and a trailing dismiss;
the thread-title description is hidden. Other notifications keep their details.
Compact drawers, bb's own and the ones plugins vendor, use shadcn's Maia
Drawer look: a blurred dark scrim and a rounded card floating 8 px from the
screen edges (above the home indicator on iPhone, clear of the rounded corners), with shadcn's wide grabber. Compact layouts keep bb's native toast placement. Undo, links, dismissal, and stacking keep bb's
existing behavior. This is a theme-only CSS override. Switching palettes
restores bb's placement. Desktop browsers without CSS anchor positioning center
toasts over the viewport instead. Native browser and operating-system banners
from bb's push-notifications plugin are system-owned and cannot be restyled by a
bb theme.

The toast presentation is CSS-only. A palette-independent content script tags
archive confirmations and single-action toasts so switching palettes can restyle an existing toast
immediately; only the selected Monokai theme applies the presentation overrides.

## Theme authoring

`CONTRACT.md` and the vendored syntax rules are included in this checkout.
Normal builds and `check:theme` use those files without a sibling repository.
To import updated rules from a Cursor Monokai source checkout, run
`bun run sync:code-theme --source <editor-theme-directory>` from this plugin.
Use `bun run check:code-theme --source <editor-theme-directory>` to compare
without writing. These commands only sync or compare syntax rules. Copy and review
upstream contract changes explicitly when importing palette changes; the local
`CONTRACT.md` is a snapshot, not a link to the editor-theme checkout. On 2026-12-29
both match `smsunarto/smsunarto-theme` at `180774a`, apart from the bb adapter
sections that `CONTRACT.md` adds here.

## Requirements

- bb 0.42+. The live UI-font setting uses the app overlay added in bb 0.42.
- bb set to **dark** appearance. The palette only restyles `.dark`; light mode
  keeps bb's defaults.
- Optional: **Berkeley Mono**. It is _not_ bundled. Install it yourself and the
  type stack picks it up. Without it, code falls back to `ui-monospace`,
  Menlo, then `monospace`. The terminal uses its own stack:
  `BerkeleyMono Nerd Font Mono`, then `Berkeley Mono`, then `monospace`.
- Optional: **SF Pro**. bb uses the Apple system font on Apple platforms. Other
  platforms need SF Pro installed or use the generic sans-serif fallback.

## The palette

<picture><img src="docs/media/palette.svg" alt="bb Monokai swatches" width="100%" /></picture>

| Role                | Value              | Where it lands                            |
| ------------------- | ------------------ | ----------------------------------------- |
| Chrome / content    | `#181818`          | sidebars, terminal, code, diffs           |
| Conversation        | `#151515`          | main agent conversation                   |
| Elevated surface    | `#1D1D1D` opaque   | popovers and tooltips                     |
| Subtle layer        | ink at 4%          | cards, inputs, dropdown triggers          |
| Control layer       | ink at 6%          | user messages, composer, headers, actions |
| Hover layer         | ink at 8%          | controls, rows, inline code               |
| Selected layer      | ink at 14%         | primary actions, selected rows            |
| Active layer        | ink at 20%         | primary hover, open ghosts                |
| Control edge        | ink at 18%, opaque | fields, buttons, pane boundaries          |
| Ink                 | `#E3E3DD`          | text and neutral layer source             |
| Accent              | `#88C0D0`          | links, mentions, search matches           |
| Success / added     | `#3FA266`          | feedback                                  |
| Warning / attention | `#F1B467`          | feedback                                  |
| Danger / removed    | `#E34671`          | feedback                                  |
| Merged              | `#B267E6`          | feedback                                  |

In-flow components composite the same alpha layer over their actual parent.
A field in a card therefore remains distinct without a card-specific color.
Borders clip the fill to the padding box, so two alpha layers do not stack
under the edge. Menus, code, terminals, and explicit solid fallbacks remain
opaque where they must hide content beneath them.

[Cursor measurements and token mapping](docs/alpha-surfaces.md) explain the
reference and how to rerun the browser composition audit.

**One meaning per hue.** A color never does two jobs. Text is one white at four
alphas (100 / 74 / 55 / 30 %), each annotated inline with its measured contrast
ratio against the ground it sits on.

## What it restyles

| Surface              | Notes                                                                                                                                                                 |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App chrome           | panes, panels, sidebar, menus, buttons, mention pills, focus rings                                                                                                    |
| Conversation links   | medium-weight accent text with a globe glyph (an envelope for mail) and an alpha-derived rounded hover surface                                                        |
| Agent replies        | Fluid prose (14px at 1512px, ~15px at 2560px) in the Codex app's markdown geometry, fenced blocks with a labeled header, task checkboxes, full-strength activity rows |
| Terminal             | all 16 ANSI colors plus 16 companion foreground tokens, one per ANSI background                                                                                       |
| Diff viewer          | addition / deletion / modified colors, gutter number grounds and role-colored numbers                                                                                 |
| Diff headers         | Diffs.com-style file headers with change-kind icons in the side panel. Open in editor is hidden there                                                                 |
| Syntax tokens        | the Cursor Monokai TextMate layer, in diffs and file previews                                                                                                         |
| Monaco editor        | the same code theme, plus JavaScript and TypeScript tokens for declarations, calls, types, and parameters                                                             |
| File tree            | the git-status column — added, untracked, renamed, modified, deleted, ignored                                                                                         |
| Inline code          | soft yellow `#EED996` on the 8% hover layer. Fenced blocks use the sugar-high token set on `#181818`                                                                  |
| Composer stop button | repainted to the danger hue                                                                                                                                           |
| Notifications        | in-app history center and desktop transient toasts                                                                                                                    |

### Syntax tokens

Token colors are not a CSS surface — Shiki writes an inline style on every span
inside a shadow root. bb 0.38 answers that with a manifest field that picks the
Shiki theme, so the plugin ships one: `themes/bb-monokai-code.json`, the same
TextMate layer as the Cursor Monokai editor theme. One hue per kind — pink machinery, cyan structure, green
callables, yellow literals, purple constants, orange parameters, gray
commentary, white for everything else.

Only the dark side is declared, so light mode keeps bb's `pierre-light`. A
diff has no language server behind it, so this is the TextMate layer alone:
tokens an editor colors from semantic tokens (a plain parameter, a declaration
in bold) stay at their TextMate color here.

## Troubleshooting

**The app still looks the same.** The palette has to be selected. Run
`bb theme set plugin:monokai:bb-monokai`, or pick **bb Monokai** under
**Settings → Appearance → Palette**.

**Only part of the app changed.** Check that bb is in dark appearance. In light
mode the palette contributes fonts only.

**Some surfaces stay off-palette.** CSS cannot reach them:

- **File-type icons.** Their 13 source swatches are declared on `:host`, so all
  48 language icons collapse to a single color.
- **Terminal cursor blink and selection alpha** remain controlled by the host.
- **Mermaid diagrams** keep a hardcoded Inter font. Colors follow the palette
  on the next render.
- **The favicon tint** comes from a fixed list, with no CSS involved.
- **Built-in bb plugin panels** (tasks, docs, github, workflows, memory) ship
  their own bundles with raw scale colors.
- **The desktop find bar (Cmd+F).** Electron draws it outside the page.

## Develop from source

Install from source as shown under [Install](#install). The `.dark` token block
in `themes/bb-monokai.css` is generated from the TypeScript palette:

```sh
$EDITOR plugins/monokai/scripts/generate-theme.ts
$EDITOR plugins/monokai/themes/bb-monokai.css
bun run --filter '@smsunarto/bb-plugin-monokai' generate:theme
bun run --filter '@smsunarto/bb-plugin-monokai' check
bb plugin reload monokai
```

The palette in `generate-theme.ts` is the only color registry: rules outside the
`@monokai-tokens` block in `themes/bb-monokai.css` reference `.dark` CSS custom
properties, never raw hexes. `themes/bb-monokai-code.json` is generated; the
syntax layer's scope map lives in `scripts/code-theme-rules.json`, also in role
names.

The generator rejects stale output, unknown roles, off-contract colors, missing
tokens, wrong role mappings, illegible pairs, and a chrome-only role on a
syntax token. The plugin build runs that check automatically.

Re-apply with `bb theme set plugin:monokai:bb-monokai` if the palette does not
refresh.
