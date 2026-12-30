import { expect, test } from "vite-plus/test";
import { readPatchFile } from "../core/patch-file.ts";
import { isoTime, parseGitLog, patchesFromGit } from "./parse.ts";
test("patchesFromGit reads each file's kind, paths, and hunks from `git show`", () => {
  const output = [
    "diff --git a/scripts/old.sh b/scripts/new.sh",
    "similarity index 100%",
    "rename from scripts/old.sh",
    "rename to scripts/new.sh",
    "diff --git a/gone.ts b/gone.ts",
    "deleted file mode 100644",
    "index 45f83c0..0000000",
    "--- a/gone.ts",
    "+++ /dev/null",
    "@@ -1 +0,0 @@",
    "-export {};",
    "diff --git a/logo.png b/logo.png",
    "new file mode 100644",
    "index 0000000..8835708",
    "Binary files /dev/null and b/logo.png differ",
    "diff --git a/with space.md b/with space.md",
    "index 7898192..422c2b7 100644",
    // git ends a path that contains a space with a tab.
    "--- a/with space.md\t",
    "+++ b/with space.md\t",
    "@@ -1 +1,2 @@",
    " a",
    "+b",
    "",
  ].join("\n");
  expect(patchesFromGit(output, 10_000)).toEqual({
    files: [
      {
        path: "scripts/new.sh",
        kind: "renamed",
        previousPath: "scripts/old.sh",
        patch: "",
        truncated: false,
      },
      {
        path: "gone.ts",
        kind: "deleted",
        previousPath: null,
        patch:
          "diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n" +
          "@@ -1 +0,0 @@\n-export {};\n",
        truncated: false,
      },
      { path: "logo.png", kind: "added", previousPath: null, patch: "", truncated: false },
      {
        path: "with space.md",
        kind: "modified",
        previousPath: null,
        patch:
          "diff --git a/with space.md b/with space.md\n--- a/with space.md\n+++ b/with space.md\n" +
          "@@ -1 +1,2 @@\n a\n+b\n",
        truncated: false,
      },
    ],
    truncated: false,
  });
});

test("parseGitLog reads NUL-terminated fields, an empty message included", () => {
  // `git log -z` ends every field and every record with a NUL.
  const record = (fields: readonly string[]) => fields.map((field) => `${field}\0`).join("");
  const output =
    record(["abc123", "2026-09-22T20:36:27-07:00", "fix: one\n\nBody.\n"]) +
    record(["e0e0e0", "2026-09-21T12:00:00-07:00", ""]) +
    record(["def456", "2026-09-21T10:00:00-07:00", "feat: two\n"]);
  expect(parseGitLog(output)).toEqual([
    { commitId: "abc123", createdAt: "2026-09-22T20:36:27-07:00", message: "fix: one\n\nBody." },
    { commitId: "e0e0e0", createdAt: "2026-09-21T12:00:00-07:00", message: "" },
    { commitId: "def456", createdAt: "2026-09-21T10:00:00-07:00", message: "feat: two" },
  ]);
  expect(parseGitLog("")).toEqual([]);
});

test("isoTime writes every offset as the same UTC instant", () => {
  expect(isoTime("2026-11-09T23:30:17-08:00")).toBe("2026-11-10T07:30:17.000Z");
  expect(isoTime("2026-11-10T07:30:17+00:00")).toBe("2026-11-10T07:30:17.000Z");
  expect(isoTime("")).toBeNull();
  expect(isoTime("not a time")).toBeNull();
});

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
