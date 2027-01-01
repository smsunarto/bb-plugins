import { expect, test } from "vite-plus/test";
import { readPatchFile } from "../core/patch-file.ts";
import { patchesFromGit } from "./parse.ts";

test("patchesFromGit truncating a single oversized hunk rewrites @@ counts to stay valid", () => {
  // Budget fits header + first 4 body lines (ctx1, -old1, +new1, ctx2), not the full hunk.
  const payload =
    "diff --git a/big.ts b/big.ts\n--- a/big.ts\n+++ b/big.ts\n@@ -1,4 +1,4 @@\n ctx1\n-old1\n+new1\n ctx2\n-old2\n+new2\n";
  const result = patchesFromGit(payload, 44);
  expect(result.truncated).toBe(true);
  const file = result.files[0]!;
  expect(file.truncated).toBe(true);
  expect(file.patch).toContain("@@ -1,3 +1,3 @@\n ctx1\n-old1\n+new1\n ctx2\n");
  expect(file.patch).not.toContain("old2");
  expect(readPatchFile(file.patch).ok).toBe(true);
  // When budget cannot fit even one body line, emit empty patch rather than a broken @@ header.
  const tiny = patchesFromGit(payload, 10);
  expect(tiny.files[0]).toMatchObject({ patch: "", truncated: true });
});
