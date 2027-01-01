import { getSingularPatch } from "@pierre/diffs";
import { describe, expect, test } from "vite-plus/test";
import { readPatchFixture } from "../../test/patch-fixtures.ts";
import { readPatchFile, type PatchFile } from "./patch-file.ts";
import { quotedPath } from "./quoted-path.ts";

const fixture = (name: string) => readPatchFixture(name);

/** The read of a patch the diff view must accept. */
function parsed(text: string): PatchFile {
  const read = readPatchFile(text);
  if (!read.ok) throw new Error(`expected a diff, got text: ${read.reason}`);
  return read.read;
}

/** Why the diff view sends a patch to text. */
function rejected(text: string): string {
  const read = readPatchFile(text);
  if (read.ok) throw new Error("expected text, got a diff");
  return read.reason;
}

/** Each file as path, kind, counts, and whether Pierre can draw its patch. */
function summary(read: PatchFile | null) {
  return read?.commits.map((commit) =>
    commit.files.map(({ file, patch }) => ({
      path: file.path,
      kind: file.kind,
      previousPath: file.previousPath,
      counts: `+${file.additions} -${file.deletions}`,
      binary: file.binary,
      drawn: patch.patch === "" ? null : getSingularPatch(patch.patch).name,
    })),
  );
}

describe("readPatchFile", () => {
  test("a GIT binary patch body is skipped, and the file is marked binary", () => {
    const read = parsed(fixture("format-patch-git-binary.patch"));
    expect(summary(read)).toEqual([
      [
        {
          path: "keep.txt",
          kind: "modified",
          previousPath: null,
          counts: "+1 -0",
          binary: false,
          drawn: "keep.txt",
        },
        {
          path: "logo.png",
          kind: "added",
          previousPath: null,
          counts: "+0 -0",
          binary: true,
          drawn: null,
        },
      ],
    ]);

    const singleDelta = [
      "diff --git a/blob.bin b/blob.bin",
      "index 8d71e6b..c7f741b 100644",
      "GIT binary patch",
      "delta 12",
      "TcmZQzU|<0R000310003100000",
      "",
      "",
    ].join("\n");
    expect(summary(parsed(singleDelta))).toEqual([
      [
        {
          path: "blob.bin",
          kind: "modified",
          previousPath: null,
          counts: "+0 -0",
          binary: true,
          drawn: null,
        },
      ],
    ]);

    expect(rejected("diff --git a/blob.bin b/blob.bin\nGIT binary patch\nnot-a-block\n")).toBe(
      "Line 3 starts a binary patch without its literal or delta line.",
    );
    expect(
      rejected("diff --git a/blob.bin b/blob.bin\nGIT binary patch\ndelta 12\nTcmZQzU\n+stray\n"),
    ).toBe("Line 5 breaks off a binary patch.");
  });

  test("quoted git paths are unquoted, octal escapes as UTF-8, astral characters intact", () => {
    expect(quotedPath('"caf\\303\\251 \\"x\\".txt"')).toBe('café "x".txt');
    expect(quotedPath('"a \\"q\\" 😀.txt"')).toBe('a "q" 😀.txt');
    const text = [
      'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
      "index 1..2 100644",
      'Binary files "a/caf\\303\\251.txt" and "b/caf\\303\\251.txt" differ',
    ].join("\n");
    expect(summary(parsed(text))![0]![0]).toMatchObject({ path: "café.txt", binary: true });
  });
});

describe("review round 5: only the forms the diff view knows draw", () => {
  test("10: a path with a character outside the BMP and an escaped tab draws by its name", () => {
    const files = parsed(fixture("review5/astro.patch")).commits[0]!.files;
    expect(files.map(({ file }) => [file.path, file.kind, file.additions, file.deletions])).toEqual(
      [["astral\u{1F600}\tq", "modified", 1, 1]],
    );
  });
});

describe("review round 6", () => {
  test("a trimmed mail signature counts only before git's version line and never drops patch lines", () => {
    const baseMail = [
      "From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001",
      "From: Alice <a@example.com>",
      "Date: Thu, 19 Nov 2026 20:35:53 -0800",
      "Subject: [PATCH] demo",
      "",
      "---",
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ];
    expect(readPatchFile([...baseMail, "--", "2.43.0"].join("\n")).ok).toBe(true);
    expect(readPatchFile([...baseMail, "-- ", "2.43.0"].join("\n")).ok).toBe(true);
    expect(readPatchFile([...baseMail, "--", "+b"].join("\n")).ok).toBe(false);
    expect(readPatchFile([...baseMail, "-- ", "+x"].join("\n")).ok).toBe(false);
    expect(readPatchFile([...baseMail, "-- ", "diff --git a/x b/x"].join("\n")).ok).toBe(false);
    expect(readPatchFile([...baseMail, "-- ", "Only in a: b"].join("\n")).ok).toBe(false);
  });
});
