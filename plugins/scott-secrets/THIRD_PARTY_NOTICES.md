# Third-party notices

The plugin's own changes are MIT, Copyright (c) 2026 Scott Sunarto. See [LICENSE](LICENSE).

## bb Secrets — `get-bb/bb`

MIT License, Copyright (c) 2026 Michael Yong.

This plugin is forked from bb's built-in Secrets plugin,
[`plugins/secrets`](https://github.com/get-bb/bb/tree/main/plugins/secrets), at
`desktop-v0.49.0` (`7b26cae79ec978fafd0a5db0e8517e94f12eb8f4`, 2026-11-06). It ships in
`dist/server.js`, `dist/app.js` and `skills/secrets/SKILL.md`. Synced through
`c037f344bd337225497b08148dec2e0e00b0f008` (2026-12-29).

Last synced with upstream `main` at `400594e4b85e080ba1ba49e3cc44e24fde9eeec9` on 2026-12-06
(latest `plugins/secrets` commit `70167bcd251d4e103f97ecfe68f6ded0bf8066b0`,
[#8977](https://github.com/get-bb/bb/pull/8977)). bb `desktop-v0.51.0` ships no
`plugins/secrets` change after the previous sync point (`b0ddaad7`, 2026-11-26).

Upstream changes not taken at this sync (reasons in [README](README.md)):

- Skipped: #8817, #8847, #8858, #8863, #8868 (dependency bumps for packages this plugin
  does not use), #7882 and #8910 (upstream's vitest setup and test deletions).
- Deferred to a shared lockfile update: #8820 (`@types/react` `^19.3.3`).
- Held for a newer workspace Plugin SDK: #7796 (`experimental_sliceUtf16Head`) and #7875
  (`experimental_BbHttpError`).

Source: <https://github.com/get-bb/bb>

## Hugeicons — `@hugeicons/core-free-icons`

MIT License. `assets/clipboard-paste.svg` is the stroke-rounded ClipboardPaste glyph from
`@hugeicons/core-free-icons` 4.2.3 (<https://hugeicons.com>), the set bb draws its own `Eye`
and `EyeOff` icons from.

## MIT License

The licence text below applies to each copyright notice above.

```text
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
