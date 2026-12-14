/**
 * Every fixture, and seeded mutations of each, either reads as text or draws
 * faithfully: Pierre's lines match each hunk header, and every `+`/`-` line
 * of the source outside commit headers, messages and mail signatures is
 * counted in a card. The reviewer's variations of each fixture draw only
 * what the strict reading lists, file for file.
 */
import { relative } from "node:path";
import { expect, test } from "vitest";
import {
  listPatchFixtures,
  readPatchFixture,
  rewriteGitPrefixes,
  wrapFormatPatchSingle,
} from "../../test/patch-fixtures.ts";
import { readPatchFile } from "../core/patch-file.ts";
import { parsePatch } from "./file-cards.tsx";
import { MAX_PATCH_BYTES, NOT_UTF8, readCapped, undrawableFile } from "./patch-file-opener.tsx";

const gitDiffBase = readPatchFixture("review/git-diff.diff");
/** New fixtures appended after the 89 original names so original fuzz seeds stay identical. */
const ADDED_FIXTURES = new Set(["git-binary-delta.diff", "nested-patch.diff"]);
const sortByName = (a: { name: string }, b: { name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
const originalCorpus = [
  ...listPatchFixtures()
    .filter((name) => !ADDED_FIXTURES.has(name))
    .map((name) => ({ name, text: readPatchFixture(name) })),
  { name: "review/format-patch-single.patch", text: wrapFormatPatchSingle(gitDiffBase) },
  {
    name: "review/git-diff-customprefix.diff",
    text: rewriteGitPrefixes(gitDiffBase, "old/", "new/"),
  },
  { name: "review/git-diff-noprefix.diff", text: rewriteGitPrefixes(gitDiffBase, "", "") },
].sort(sortByName);
const addedCorpus = listPatchFixtures()
  .filter((name) => ADDED_FIXTURES.has(name))
  .map((name) => ({ name, text: readPatchFixture(name) }));
const corpus = [...originalCorpus, ...addedCorpus];
const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const INSERTS = [
  "+x",
  "-x",
  " x",
  "",
  "--flag",
  "-- ",
  "--",
  "\\ No newline at end of file",
  "@@ -1 +1 @@",
  "--- a/z",
  "+++ b/z",
  "diff --git a/z b/z",
  "Binary files a/q and b/q differ",
];
const MUTATIONS = 40;

/** mulberry32: the same mutations on every run. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return (((value ^ (value >>> 14)) >>> 0) % below) as number;
  };
}

function mutate(text: string, pick: (below: number) => number): string {
  const lines = text.split("\n");
  const at = pick(lines.length);
  switch (pick(5)) {
    case 0:
      lines.splice(at, 1);
      break;
    case 1:
      lines.splice(at, 0, lines[at]!);
      break;
    case 2:
      lines.splice(at, 0, INSERTS[pick(INSERTS.length)]!);
      break;
    case 3: {
      const hunks = lines.flatMap((line, index) => (HUNK.test(line) ? [index] : []));
      const hunk = hunks[pick(Math.max(hunks.length, 1))];
      if (hunk !== undefined)
        lines[hunk] = lines[hunk]!.replace(/\d+/g, (n) =>
          String(Math.max(0, Number(n) + pick(3) - 1)),
        );
      break;
    }
    default:
      lines.length = at;
  }
  return lines.join("\n");
}

/** Old and new line counts the patch's hunk headers state. */
function stated(patch: string) {
  let old = 0;
  let next = 0;
  for (const line of patch.split("\n")) {
    const header = HUNK.exec(line);
    if (!header) continue;
    old += header[1] === undefined ? 1 : Number(header[1]);
    next += header[2] === undefined ? 1 : Number(header[2]);
  }
  return { old, next };
}

const COMMIT = [
  /^From [0-9a-f]{40} Mon Sep 17 00:00:00 2001$/,
  /^From \S+ \w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4}$/,
  /^commit [0-9a-f]{7,}/,
];

/**
 * The source's `+` and `-` lines, counted apart from the parser: lines in a
 * preamble, a commit's header and message (up to its first `diff --git`),
 * and a mail's text after its signature are no change; neither are a file's
 * `---`/`+++` pair before its first hunk header.
 */
function sourceChanges(text: string) {
  const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
  const counts = { additions: 0, deletions: 0, trailers: 0 };
  const commit: Commit = {
    inMessage: true,
    mail: false,
    separated: false,
    boundary: null as string | null,
  };
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (startsCommit(line, lines[index + 1] ?? "")) {
      Object.assign(commit, {
        inMessage: true,
        mail: line.startsWith("From "),
        separated: false,
        boundary: null,
      });
      continue;
    }
    if (passMessageLine(line, commit)) continue;
    const pair = startsPair(lines, index);
    if (line.startsWith("diff --git ") || line.startsWith("Binary files "))
      commit.inMessage = false;
    // In a mail, a ---/+++ pair starts a file only past the message's --- line.
    else if (pair && (!commit.mail || commit.separated)) commit.inMessage = false;
    if (commit.inMessage || pair) continue;
    if (commit.mail && line === "-- ") commit.inMessage = true;
    else count(line, counts);
  }
  return counts;
}

type Commit = { inMessage: boolean; mail: boolean; separated: boolean; boundary: string | null };

/** Notes a mail's boundary and `---` line; true for a MIME boundary line, which is no change. */
function passMessageLine(line: string, commit: Commit): boolean {
  if (commit.inMessage && commit.mail) {
    commit.boundary ??=
      /^Content-Type: multipart\/.*boundary="?([^";\s]+)/i.exec(line)?.[1] ?? null;
    if (line === "---") commit.separated = true;
  }
  return (
    commit.boundary !== null &&
    (line === `--${commit.boundary}` || line === `--${commit.boundary}--`)
  );
}

function startsCommit(line: string, next: string): boolean {
  return COMMIT.some((start) => start.test(line)) && /^[A-Za-z][\w-]*:/.test(next);
}

/** A file's `---`/`+++` pair before its first hunk header. */
function startsPair(lines: string[], index: number): boolean {
  const line = lines[index]!;
  const next = lines[index + 1] ?? "";
  return (
    (line.startsWith("--- ") &&
      next.startsWith("+++ ") &&
      Boolean(lines[index + 2]?.startsWith("@@"))) ||
    (line.startsWith("+++ ") &&
      Boolean(lines[index - 1]?.startsWith("--- ")) &&
      next.startsWith("@@"))
  );
}

function count(
  line: string,
  counts: { additions: number; deletions: number; trailers: number },
): void {
  // A signature may also be a hunk's deletion of "-" or "- ", when its counts say so.
  if (line === "-- " || line === "--") counts.trailers++;
  else if (line.startsWith("+")) counts.additions++;
  else if (line.startsWith("-")) counts.deletions++;
}

function checkFaithful(text: string): void {
  const read = readPatchFile(text);
  if (!read.ok) return;
  expect(undrawableFile(read.read)).toBeNull();
  for (const commit of read.read.commits)
    for (const { file, patch } of commit.files) {
      if (patch.patch === "") continue;
      const drawn = parsePatch(patch.patch);
      expect(drawn, file.path).not.toBeNull();
      const counts = stated(patch.patch);
      expect({ old: drawn!.deletionLines.length, next: drawn!.additionLines.length }).toEqual(
        counts,
      );
      let additions = 0;
      let deletions = 0;
      for (const hunk of drawn!.hunks) {
        additions += hunk.additionLines;
        deletions += hunk.deletionLines;
      }
      expect({ additions, deletions }, file.path).toEqual({
        additions: file.additions,
        deletions: file.deletions,
      });
    }
  if (read.read.omitted > 0) return;
  const { additions, deletions } = read.read;
  const source = sourceChanges(text);
  expect(additions, "every + line of the source is in a card").toBe(source.additions);
  expect(
    deletions - source.deletions,
    "every - line of the source is in a card",
  ).toBeGreaterThanOrEqual(0);
  expect(deletions - source.deletions).toBeLessThanOrEqual(source.trailers);
}

test.each(corpus.map(({ name, text }, seed) => [relative(".", name), text, seed] as const))(
  "%s and %#'s mutations read as text or draw every line",
  (name, text, seed) => {
    checkFaithful(text);
    const pick = random(seed + 1);
    for (let round = 0; round < MUTATIONS; round++) {
      const mutated = mutate(text, pick);
      try {
        checkFaithful(mutated);
      } catch (error) {
        throw new Error(`${name}, mutation ${round}:\n${mutated}\n${String(error)}`, {
          cause: error,
        });
      }
    }
  },
);

/** The reviewers' variations of each input, and the input itself as the control. */
const VARIATIONS: [string, (text: string) => string][] = [
  ["control", (text) => text],
  ["an added line after the end", (text) => `${text.replace(/\n?$/, "\n")}+extra\n`],
  ["a --flag line after the end", (text) => `${text.replace(/\n?$/, "\n")}--flag\n`],
  ["an empty +++ label", (text) => text.replace(/^\+\+\+ .*$/m, "+++ ")],
  ["an empty --- label", (text) => text.replace(/^--- (?=.*\n\+\+\+ )[^\n]*$/m, "--- ")],
  ["no blank before the first diff", (text) => text.replace(/\n\n+(?=diff --git )/, "\n")],
  [
    "the first hunk counts one more",
    (text) =>
      text.replace(
        /^@@ -(\d+),?(\d*) \+(\d+),?(\d*) @@/m,
        (_, a, b, c, d) => `@@ -${a},${Number(b || 1) + 1} +${c},${Number(d || 1) + 1} @@`,
      ),
  ],
  [
    "the first hunk counts one less",
    (text) =>
      text.replace(
        /^@@ -(\d+),?(\d*) \+(\d+),?(\d*) @@/m,
        (_, a, b, c, d) =>
          `@@ -${a},${Math.max(0, Number(b || 1) - 1)} +${c},${Math.max(0, Number(d || 1) - 1)} @@`,
      ),
  ],
  ["an Only in record", (text) => `Only in b: extra\n${text}`],
  [
    "a hunk that starts back at line 1",
    (text) => `${text.replace(/\n?$/, "\n")}@@ -1 +1 @@\n-p\n+q\n`,
  ],
  ["a doubled diff --git line", (text) => text.replace(/^(diff --git .*)$/m, "$1\n$1")],
  // Round 5's: a backslash line git doesn't write, a signature, a no-newline marker at the end.
  [
    "a bad marker after a deletion",
    (text) => text.replace(/^(-[^-].*)$/m, "$1\n\\ arbitrary-marker"),
  ],
  ["a dash signature at the end", (text) => `${text.replace(/\n?$/, "\n")}-- \n2.0\n`],
  [
    "a no-newline marker at the end",
    (text) => `${text.replace(/\n?$/, "\n")}\\ No newline at end of file\n`,
  ],
  [
    "a mail message that runs into its diff",
    (text) => text.replace(/^(Subject: .*)\n(?:.*\n)*?(?=diff --git )/m, "$1\n"),
  ],
];

/** Fixtures that read as text as they are: each is malformed, or one a strict reading can't be sure of. */
const TEXT_CONTROLS = new Set([
  "malformed/badhunk.patch",
  "malformed/git-show-merge-cc.patch",
  "malformed/overcount-plain.diff",
  "malformed/prose.diff",
  "malformed/prose2.patch",
  "malformed/truncated-sig.patch",
  "malformed/undercount.patch",
  "review/omitted.patch",
  "review/plain-context.diff",
  "review/plain-ru-nul.diff",
  "review/svn.diff",
  "review2/format-patch-attach.patch",
  "review2/format-patch-inline.patch",
  "review2/gnu-ru-binary.diff",
  "review2/gnu-ru-names.diff",
  "review2/log-fuller-stat.patch",
  "review2/log-oneline-stat.patch",
  "review2/plain-binary-and.diff",
  "review2/r1-badheader.patch",
  "review2/sig-nospace.patch",
  "review2/trailing-bullets.patch",
  "review2/two-hunks-blank-late.patch",
  "review2/under-blank-extra.patch",
  "review3/log-custom-format.patch",
  "review3/mbox-series.patch",
  "review3/svn-props.diff",
  "review3/under-stray-extra.patch",
  "review4/custom-log.patch",
  "review4/empty-label.diff",
  "review4/mail-separator-removed.patch",
  "review4/only-in.diff",
  "review4/two-files-bad-counts.diff",
  "review5/binary-pair.diff",
  "review5/empty-mail.patch",
  "review5/encoding.patch",
  "review5/inflated-counts.diff",
  "review5/inline.mbox.patch",
  "review5/kind.patch",
  "review5/only.mbox.patch",
  "review5/raw.patch",
  "review5/relay.patch",
  "review5/submodule.patch",
  "review6/binary-conflict.diff",
  "review6/label.diff",
  "review6/marker-start.diff",
  "review6/override0.patch",
  "review6/rawpaths.patch",
  "review6/rename-conflict.diff",
]);

/** What a draw shows, file by file: its commit's subject, path and counts. */
function drawnList(text: string) {
  const read = readPatchFile(text);
  if (!read.ok) return null;
  return read.read.commits.flatMap((commit) =>
    commit.files.map(({ file }) => ({
      subject: commit.subject,
      path: file.path,
      additions: file.additions,
      deletions: file.deletions,
    })),
  );
}

test("every fixture that should draw does, as it is", () => {
  const text = corpus.filter(({ text }) => drawnList(text) === null).map(({ name }) => name);
  expect(new Set(text.map((name) => relative(".", name)))).toEqual(TEXT_CONTROLS);
});

test.each(corpus.map(({ name, text }) => [relative(".", name), text] as const))(
  "%s: every variation either reads as text or draws faithfully",
  (name, text) => {
    let draws = 0;
    for (const [variation, change] of VARIATIONS) {
      const changed = change(text);
      const drawn = drawnList(changed);
      if (drawn === null) continue;
      draws++;
      try {
        checkFaithful(changed);
      } catch (error) {
        throw new Error(`${name}, ${variation}:\n${changed}\n${String(error)}`, { cause: error });
      }
    }
    // The control draws, at least, unless the fixture reads as text as it is.
    if (!TEXT_CONTROLS.has(name)) expect(draws, name).toBeGreaterThan(0);
  },
);

/** Finite ReadableStream emitting `totalBytes` ASCII bytes in `chunkSize` chunks and closing. */
function streamBytes(totalBytes: number, chunkSize: number): ReadableStream<Uint8Array> {
  const full = new Uint8Array(chunkSize).fill(0x61);
  let remaining = totalBytes;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (remaining <= 0) {
        controller.close();
        return;
      }
      const next = Math.min(remaining, chunkSize);
      remaining -= next;
      controller.enqueue(next === chunkSize ? full : full.subarray(0, next));
    },
  });
}

test("generated large multi-file, multi-hunk, high-offset, asymmetric-count and binary-delta patches draw, and non-UTF8 or over-cap streams fall back at the byte decoder", async () => {
  // Replaces the 2.13 MB review-corpus.json.br dump (max 80 files, 28 hunks, start 12077, 3723 deleted lines, 988 new-side lines, 688 KB, 3 non-UTF8 files, 1 delta binary).
  const largeFileSections: string[] = [];

  // File 0: 28 hunks climbing past 9999 and 12000 (starts 100 .. 12250).
  const multiHunkLines: string[] = [
    "diff --git a/src/mod-00/file.ts b/src/mod-00/file.ts",
    "index 1111111..2222222 100644",
    "--- a/src/mod-00/file.ts",
    "+++ b/src/mod-00/file.ts",
  ];
  for (let h = 0; h < 28; h++) {
    const start = 100 + h * 450;
    const body = `${"x".repeat(200)}_${h}`;
    multiHunkLines.push(
      `@@ -${start},4 +${start},4 @@ export function fn${h}() {`,
      ` // ctx ${body}`,
      `-const oldVal_${h} = "${body}";`,
      `+const newVal_${h} = "${body}";`,
      ` // end ${body}`,
      ` return newVal_${h};`,
    );
  }
  largeFileSections.push(multiHunkLines.join("\n"));

  // File 1: large deleted file with 3,725 deletions (>1000 and >255).
  const bigDeleteLines: string[] = [
    "diff --git a/src/legacy/removed.ts b/src/legacy/removed.ts",
    "deleted file mode 100644",
    "index 1111111..0000000",
    "--- a/src/legacy/removed.ts",
    "+++ /dev/null",
    "@@ -1,3725 +0,0 @@",
  ];
  for (let line = 0; line < 3725; line++) {
    bigDeleteLines.push(`-export const removed_${line} = ${line};`);
  }
  largeFileSections.push(bigDeleteLines.join("\n"));

  // File 2: large asymmetric modified hunk at start 12077 (320 old-side -> 1,000 new-side: 20 ctx, 300 del, 980 add).
  const asymmetricLines: string[] = [
    "diff --git a/src/large/asymmetric.ts b/src/large/asymmetric.ts",
    "index 1111111..2222222 100644",
    "--- a/src/large/asymmetric.ts",
    "+++ b/src/large/asymmetric.ts",
    "@@ -12077,320 +12077,1000 @@ export function big() {",
  ];
  for (let i = 0; i < 10; i++) asymmetricLines.push(` const head_${i} = ${i};`);
  for (let i = 0; i < 300; i++) asymmetricLines.push(`-const old_${i} = ${i};`);
  for (let i = 0; i < 980; i++) asymmetricLines.push(`+const next_${i} = ${i};`);
  for (let i = 0; i < 10; i++) asymmetricLines.push(` const tail_${i} = ${i};`);
  largeFileSections.push(asymmetricLines.join("\n"));

  // Files 3..79: 77 more multi-hunk files so the total reaches 80 files and >680 KB.
  for (let fileIndex = 3; fileIndex < 80; fileIndex++) {
    const path = `src/mod-${String(fileIndex).padStart(2, "0")}/file.ts`;
    const hunks: string[] = [
      `diff --git a/${path} b/${path}`,
      "index 1111111..2222222 100644",
      `--- a/${path}`,
      `+++ b/${path}`,
    ];
    for (let h = 0; h < 4; h++) {
      const start = h * 40 + 1;
      const body = `${"x".repeat(360)}_${fileIndex}_${h}`;
      hunks.push(
        `@@ -${start},4 +${start},4 @@ export function fn${h}() {`,
        ` // ctx ${body}`,
        `-const oldVal_${h} = "${body}";`,
        `+const newVal_${h} = "${body}";`,
        ` // end ${body}`,
        ` return newVal_${h};`,
      );
    }
    largeFileSections.push(hunks.join("\n"));
  }
  const largeDiff = `${largeFileSections.join("\n")}\n`;
  expect(largeDiff.length).toBeGreaterThan(680_000);

  const expectedAdditions = 28 + 0 + 980 + 77 * 4;
  const expectedDeletions = 28 + 3725 + 300 + 77 * 4;

  const largeMail = [
    "From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001",
    "From: Ada <ada@example.com>",
    "Date: Thu, 19 Nov 2026 18:42:00 -0800",
    "Subject: [PATCH] generated large patch with binary delta and",
    " folded subject line",
    "",
    "---",
    " blob.bin | Bin 100 -> 114 bytes",
    "",
    "diff --git a/blob.bin b/blob.bin",
    "index 8d71e6b..c7f741b 100644",
    "GIT binary patch",
    "delta 14",
    "VcmZQzU|<0R000310003100000001BW",
    "",
    "delta 12",
    "TcmZQzU|<0R000310003100000",
    "",
    largeDiff.trimEnd(),
    "-- ",
    "2.56.0",
    "",
  ].join("\n");

  const largeShow = [
    "commit 2222222222222222222222222222222222222222",
    "Author: Ada <ada@example.com>",
    "Date:   Thu Nov 19 18:42:00 2026 -0800",
    "",
    "    generated large show",
    "",
    largeDiff,
  ].join("\n");

  for (const [label, payload, expectedFiles] of [
    ["large-diff", largeDiff, 80],
    ["large-mail", largeMail, 81],
    ["large-show", largeShow, 80],
  ] as const) {
    const decoded = await readCapped(new Response(payload), MAX_PATCH_BYTES);
    if (decoded === null || decoded === NOT_UTF8)
      throw new Error(`${label}: unexpected decoder fallback`);
    const result = readPatchFile(decoded);
    if (!result.ok) throw new Error(`${label}: ${result.reason}`);
    expect(result.read.files, label).toBe(expectedFiles);
    expect(result.read.additions, label).toBe(expectedAdditions);
    expect(result.read.deletions, label).toBe(expectedDeletions);
    expect(undrawableFile(result.read), label).toBeNull();
    checkFaithful(decoded);

    const files = result.read.commits[0]!.files;
    const multiHunk = parsePatch(
      files.find(({ file }) => file.path === "src/mod-00/file.ts")!.patch.patch,
    )!;
    expect(multiHunk.hunks, label).toHaveLength(28);
    expect(multiHunk.hunks[0], label).toMatchObject({ deletionStart: 100, additionStart: 100 });
    expect(multiHunk.hunks[27], label).toMatchObject({
      deletionStart: 12250,
      additionStart: 12250,
    });

    const removed = files.find(({ file }) => file.path === "src/legacy/removed.ts")!;
    expect(removed.file, label).toMatchObject({ kind: "deleted", additions: 0, deletions: 3725 });
    expect(parsePatch(removed.patch.patch)!.hunks[0], label).toMatchObject({
      deletionStart: 1,
      deletionCount: 3725,
      additionCount: 0,
    });

    const asymmetric = files.find(({ file }) => file.path === "src/large/asymmetric.ts")!;
    expect(asymmetric.file, label).toMatchObject({
      kind: "modified",
      additions: 980,
      deletions: 300,
    });
    expect(parsePatch(asymmetric.patch.patch)!.hunks[0], label).toMatchObject({
      deletionStart: 12077,
      additionStart: 12077,
      deletionCount: 320,
      additionCount: 1000,
    });
  }

  // Non-UTF8 payloads in diff, mail, and show forms fall back at the byte decoder.
  const latin1Hunk = Buffer.concat([
    Buffer.from("diff --git a/caf.txt b/caf.txt\n--- a/caf.txt\n+++ b/caf.txt\n@@ -1 +1 @@\n-caf"),
    Buffer.from([0xe9]),
    Buffer.from("\n+caf"),
    Buffer.from([0xe8]),
    Buffer.from("\n"),
  ]);
  const nonUtf8Forms = [
    ["diff", latin1Hunk],
    [
      "mail",
      Buffer.concat([
        Buffer.from(
          "From 1111111111111111111111111111111111111111 Mon Sep 17 00:00:00 2001\nFrom: A <a@b>\nDate: Thu, 19 Nov 2026 18:42:00 -0800\nSubject: [PATCH] s\n\n---\n",
        ),
        latin1Hunk,
      ]),
    ],
    [
      "show",
      Buffer.concat([
        Buffer.from(
          "commit 1111111111111111111111111111111111111111\nAuthor: A <a@b>\nDate:   Thu Nov 19 18:42:00 2026 -0800\n\n    s\n\n",
        ),
        latin1Hunk,
      ]),
    ],
  ] as const;
  for (const [label, bytes] of nonUtf8Forms) {
    expect(await readCapped(new Response(bytes), MAX_PATCH_BYTES), label).toBe(NOT_UTF8);
  }

  // Exact cap passes and cap + 1 returns null on finite streams (catches raised, lowered, or removed limits).
  const atCap = await readCapped(
    new Response(streamBytes(MAX_PATCH_BYTES, 1024 * 1024)),
    MAX_PATCH_BYTES,
  );
  expect(typeof atCap === "string" ? atCap.length : atCap).toBe(MAX_PATCH_BYTES);
  const overCap = await readCapped(
    new Response(streamBytes(MAX_PATCH_BYTES + 1, 1024 * 1024)),
    MAX_PATCH_BYTES,
  );
  expect(overCap).toBeNull();
});

test("a blank line standing for context draws as an empty context line", () => {
  const read = readPatchFile(readPatchFixture("review2/gnu-suppress-blank-empty.diff"));
  if (!read.ok) throw new Error(read.reason);
  const drawn = parsePatch(read.read.commits[0]!.files[0]!.patch.patch)!;
  expect(drawn.deletionLines).toEqual(["one\n", "\n", "two\n", "three\n", "\n", "five\n"]);
  expect(drawn.additionLines).toEqual(["one\n", "\n", "TWO\n", "three\n", "\n", "five\n"]);
});

test.each(["arbitrary-marker", "No newline at end of file"])(
  "the review mutation's %s marks the final old line only",
  (marker) => {
    const read = readPatchFile(
      `--- a/oracle.txt\n+++ b/oracle.txt\n@@ -1,2 +1,2 @@\n ctx-oracle\n-old-oracle\n\\ ${marker}\n+new-oracle\n`,
    );
    if (!read.ok) throw new Error(read.reason);
    const drawn = parsePatch(read.read.commits[0]!.files[0]!.patch.patch)!;
    expect(drawn.deletionLines).toEqual(["ctx-oracle\n", "old-oracle"]);
    expect(drawn.additionLines).toEqual(["ctx-oracle\n", "new-oracle\n"]);
    expect(drawn.hunks[0]).toMatchObject({ noEOFCRDeletions: true, noEOFCRAdditions: false });
  },
);

test.each([
  ["@@ -1,2 +1,2 @@\n-old\n\\ arbitrary-marker\n+new\n rest\n", "before the last line on its side"],
  [
    "@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n@@ -4 +4 @@\n-more\n+later\n",
    "past a no-newline marker on the same side",
  ],
])("a no-newline marker before more lines on its side falls back to text", (hunks, reason) => {
  expect(readPatchFile(`--- old\n+++ new\n${hunks}`)).toEqual({
    ok: false,
    reason: expect.stringContaining(reason),
  });
});
