# Third-party notices — GTD Sidebar

The plugin's own code is MIT, Copyright (c) 2026 Scott Sunarto. See [LICENSE](LICENSE).

This package also ships code and artwork from the projects below, under their own
terms. Every entry is MIT licensed; the licence text is given once at the end and
applies to each copyright notice listed here.

---

## bb — `get-bb/bb`

MIT License, Copyright (c) 2026 Michael Yong.

| What                                                                                                                                                                                                                                          | Where it ships                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| The whole plugin, forked from `examples/plugins/t3sidebar` at commit `f13c2d35f96540012b305f3b555839b30e1b6163` (2026-08-07)                                                                                                                  | `dist/app.js`, `dist/server.js`, `dist/app.css` |
| Inline thread rename from `plugins/thread-list/app/rows/SidebarInlineRename.tsx` at `desktop-v0.44.0` (`0baa605b32a0`), synced to `main` at `c037f344bd33` (2026-12-29) ; skipped changes are listed in [README → Credits](README.md#credits) | `dist/app.js`                                   |
| `use-compact-viewport` and `use-media-query` from bb's plugin component registry at `desktop-v0.44.0`                                                                                                                                         | `dist/app.js`                                   |
| shadcn/ui-derived components, vendored through bb's plugin component registry                                                                                                                                                                 | `dist/app.js`                                   |
| The Archived shelf from `c58be61fb9` (#10690)                                                                                                                                                                                                 | `dist/app.js`                                   |
| The model makers' logos and the rules that match them, from `plugins/bb-harness/src/model-icon` at `5ef22c4629` (#10689)                                                                                                                      | `dist/app.js`                                   |

Source: <https://github.com/get-bb/bb>

---

## bb-plugin-thread-namer — `suiramdev/bb-plugin-thread-namer`

MIT License, Copyright (c) 2026 Marius Nouchet.

The thread naming lifecycle is adapted from commit
`023d1229db020330a940e4bff060e23bd4b278d8`. It ships in `dist/server.js`.

Source: <https://github.com/suiramdev/bb-plugin-thread-namer>

---

## shadcn/ui

MIT License, Copyright (c) 2023 shadcn.

The select and icon components under `components/ui/` are derived from shadcn/ui and
are compiled into `dist/app.js`.

Source: <https://github.com/shadcn-ui/ui>

---

## Hugeicons Free Icons

MIT License, Copyright (c) 2025 Hugeicons.

Covers `@hugeicons/react` and the free icon artwork of `@hugeicons/core-free-icons`.
The React component and the icon paths it draws are compiled into `dist/app.js`.

Source: <https://github.com/hugeicons/hugeicons-react>

---

## LobeHub icons — `lobehub/lobe-icons`

MIT License, Copyright (c) 2023 LobeHub.

The model makers' logos, by way of bb. Compiled into `dist/chunks/`. Each logo is its
owner's trademark and only names who made a model.

Source: <https://github.com/lobehub/lobe-icons>

---

## zod

MIT License, Copyright (c) 2025 Colin McDonnell.

Compiled into `dist/server.js`.

Source: <https://github.com/colinhacks/zod>

---

## TanStack Virtual — `@tanstack/react-virtual`, `@tanstack/virtual-core`

MIT License, Copyright (c) 2021-present Tanner Linsley.

`useVirtualizer` windows the thread list, so only the rows in and near view
mount. Compiled into `dist/app.js`.

Source: <https://github.com/TanStack/virtual>

---

## Not shipped here

React, `clsx`, `tailwind-merge`, `@radix-ui/react-select`,
`@radix-ui/react-context-menu`, `@radix-ui/react-dropdown-menu` and `@get-bb/plugin-sdk`
are **not** bundled in this package. The bb app provides them at run time, so their
licences travel with bb, not with this plugin.

---

## MIT License

The following text applies to every entry above, together with that entry's own
copyright notice.

```
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
