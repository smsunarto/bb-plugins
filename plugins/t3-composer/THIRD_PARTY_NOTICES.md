# Third-party notices

Composer implementation and vendored UI: BB, copyright (c) 2026 Michael Yong, MIT. Forked from `plugins/composer` at d4fa9cb1251d8b2a11a5e32b6934a89792a27358, a commit absent from get-bb/bb's main whose plugin content matches main at 21d5db72c; synced through 400594e4b8 on 2026-12-06 (latest `plugins/composer` change b007ffd18), except #7786, #8074, #8701's `destination` rename, the #8820, #8863 and #8853 dependency bumps and #8910's test deletions (see README). `@bb-plugins/ui`'s `lib/shared-resize-observer.ts` is copied from `packages/shared-ui` at 2d04779a1 and its `lib/ime-keyboard.ts` from `packages/shared-ui` at b91c67ff54. `src/editor/prompt-native-line-break.ts` and its test are from `plugins/composer` at e05f2367be; the fork was checked against c037f344bd on 2026-12-29. The original MIT license is retained in LICENSE.

Composer styling and send artwork adapted from T3 Code at f6a9315d19284422e2f2718e487c16acda4ba24e (`ComposerSurface.tsx`, `ComposerControl.tsx`, `ChatComposer.tsx`, `ComposerPrimaryActions.tsx`).

Prompt suggestion hook, prompt copy, and composer ghost-text interaction adapted from T3 Code at fa02e0d78135e4b06892ac35f62213f0e592aac7 (`usePromptSuggestion.ts`, `usePromptSuggestion.test.ts`, `composerCommandKey.ts`, `ChatComposer.tsx`, `ComposerPromptEditorTiptap.tsx`, `CodexAdapterV2.ts`). Right Arrow accepting a suggestion is from `801f81d722` (#49818) and `5d958eea24` (#50192).

MIT License

Copyright (c) 2026 T3 Tools Inc.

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
