# Video.js player

`src/player.js.br` is the previous browser module compressed with Brotli. Its input is the exact
default export of `packages/video-player/src/player.ts` at `4f421d6c56`. The module contains the
unmodified Video.js player and skin from `@videojs/html` 10.1.0 (Apache-2.0). It comes from
a minified Bun browser ESM build of the entry restored by the command below.

To reproduce the packed file from the repository root with Node 24 or inspect its original text,
run these commands.

```sh
node --input-type=module <<'JS'
import { execFileSync } from "node:child_process";
import { brotliCompressSync } from "node:zlib";
import { writeFileSync } from "node:fs";
const module = execFileSync("git", ["show", "4f421d6c56:packages/video-player/src/player.ts"]);
const { default: source } = await import("data:text/javascript;base64," + module.toString("base64"));
writeFileSync("packages/video-player/src/player.js.br", brotliCompressSync(source));
JS
git show 17e1adfecb^:plugins/html/vendor/video-player-entry.ts
```

When updating the module, refresh the version and entry hash in `src/player.ts`, both strong
ETags (the first 32 hex digits of the SHA-256 of each encoding), and the decoded SHA-256 in
`plugins/genui/src/server/server.test.ts`. Run the server test and the GenUI production build. The build
includes the compressed bytes, so a deployed server needs no vendor checkout or network fetch.
