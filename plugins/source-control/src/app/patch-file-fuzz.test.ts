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
} from "../../test/patch-fixtures.ts";
import { readPatchFile } from "../core/patch-file.ts";
import { parsePatch } from "./file-cards.tsx";
import { MAX_PATCH_BYTES, NOT_UTF8, readCapped, undrawableFile } from "./patch-file-opener.tsx";

const all = listPatchFixtures();
/** Retained real-world regression slices, tested directly below rather than mutated 40x. */
const RETAINED = "real/retained/";
/** New fuzz fixtures appended after the 89 original names so original fuzz seeds stay identical. */
const ADDED_FIXTURES = new Set(["nested-patch.diff"]);
const gitDiffBase = readPatchFixture("review/git-diff.diff");
const sortByName = (a: { name: string }, b: { name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
const originalCorpus = [
  ...all
    .filter((name) => !name.startsWith(RETAINED) && !ADDED_FIXTURES.has(name))
    .map((name) => ({ name, text: readPatchFixture(name) })),
  {
    name: "review/git-diff-customprefix.diff",
    text: rewriteGitPrefixes(gitDiffBase, "old/", "new/"),
  },
  { name: "review/git-diff-noprefix.diff", text: rewriteGitPrefixes(gitDiffBase, "", "") },
].sort(sortByName);
const addedCorpus = all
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

test("retained real regression patches draw faithfully with their exact shapes", async () => {
  const retained = all.filter((name) => name.startsWith(RETAINED));
  expect(retained).toEqual([
    "real/retained/6853f26cb-diff.diff",
    "real/retained/diff-003d1fc9906d.patch",
    "real/retained/diff-0738df9ffe47.patch",
    "real/retained/mail-f8d7aee00e98.patch",
  ]);
  const reads = new Map<string, ReturnType<typeof readPatchFile>>();
  for (const name of retained) {
    const decoded = await readCapped(new Response(readPatchFixture(name)), MAX_PATCH_BYTES);
    if (decoded === null || decoded === NOT_UTF8)
      throw new Error(`${name}: unexpected decoder fallback`);
    const result = readPatchFile(decoded);
    if (!result.ok) throw new Error(`${name}: ${result.reason}`);
    expect(undrawableFile(result.read), name).toBeNull();
    checkFaithful(decoded);
    reads.set(name, result);
  }

  // 6853f26cb-diff.diff: high start offsets above 9999 and 12000 (12077 / 12009).
  const highStart = reads.get("real/retained/6853f26cb-diff.diff")!;
  if (!highStart.ok) throw new Error(highStart.reason);
  const indexJs = highStart.read.commits[0]!.files.find(({ file }) =>
    file.path.endsWith("dist/index.js"),
  )!;
  expect(parsePatch(indexJs.patch.patch)!.hunks[0]).toMatchObject({
    deletionStart: 12077,
    additionStart: 12077,
  });

  // diff-0738df9ffe47.patch: 988-line new file (@@ -0,0 +1,988 @@).
  const bigAdd = reads.get("real/retained/diff-0738df9ffe47.patch")!;
  if (!bigAdd.ok) throw new Error(bigAdd.reason);
  const crewTest = bigAdd.read.commits[0]!.files[0]!;
  expect(crewTest.file).toMatchObject({
    path: "plugins/captain/src/server/crew.test.ts",
    kind: "added",
    additions: 988,
    deletions: 0,
  });
  expect(parsePatch(crewTest.patch.patch)!.hunks[0]).toMatchObject({
    additionStart: 1,
    additionCount: 988,
    deletionCount: 0,
  });

  // diff-003d1fc9906d.patch: 3,723-line deleted file (@@ -1,3723 +0,0 @@).
  const bigDelete = reads.get("real/retained/diff-003d1fc9906d.patch")!;
  if (!bigDelete.ok) throw new Error(bigDelete.reason);
  const removedServer = bigDelete.read.commits[0]!.files[0]!;
  expect(removedServer.file).toMatchObject({
    path: "plugins/scott-docs/server.ts",
    kind: "deleted",
    additions: 0,
    deletions: 3723,
  });
  expect(parsePatch(removedServer.patch.patch)!.hunks[0]).toMatchObject({
    deletionStart: 1,
    deletionCount: 3723,
    additionCount: 0,
  });

  // mail-f8d7aee00e98.patch: multi-digit delta 914 / delta 12 binary block + following text file.
  const deltaMail = reads.get("real/retained/mail-f8d7aee00e98.patch")!;
  if (!deltaMail.ok) throw new Error(deltaMail.reason);
  expect(deltaMail.read.commits[0]!.files.map(({ file }) => [file.path, file.binary])).toEqual([
    ["plugins/gtd-sidebar/lib/project-groups.ts", true],
    ["plugins/gtd-sidebar/test/machine-colors.test.ts", false],
  ]);
});

test("generated 80-file scale patch draws, and non-UTF8 or over-cap streams fall back at the byte decoder", async () => {
  const sections: string[] = [];
  for (let fileIndex = 0; fileIndex < 80; fileIndex++) {
    const path = `src/mod-${String(fileIndex).padStart(2, "0")}/file.ts`;
    const hunks: string[] = [
      `diff --git a/${path} b/${path}`,
      "index 1111111..2222222 100644",
      `--- a/${path}`,
      `+++ b/${path}`,
    ];
    const hunkCount = fileIndex === 0 ? 28 : 4;
    for (let h = 0; h < hunkCount; h++) {
      const start = h * 40 + 1;
      const body = `${"x".repeat(200)}_${fileIndex}_${h}`;
      hunks.push(
        `@@ -${start},4 +${start},4 @@ export function fn${h}() {`,
        ` // ctx ${body}`,
        `-const oldVal_${h} = "${body}";`,
        `+const newVal_${h} = "${body}";`,
        ` // end ${body}`,
        ` return newVal_${h};`,
      );
    }
    sections.push(hunks.join("\n"));
  }
  const largeDiff = `${sections.join("\n")}\n`;
  const decoded = await readCapped(new Response(largeDiff), MAX_PATCH_BYTES);
  if (decoded === null || decoded === NOT_UTF8) throw new Error("unexpected decoder fallback");
  const result = readPatchFile(decoded);
  if (!result.ok) throw new Error(result.reason);
  expect(result.read.files).toBe(80);
  expect(result.read.additions).toBe(28 + 79 * 4);
  expect(result.read.deletions).toBe(28 + 79 * 4);
  expect(parsePatch(result.read.commits[0]!.files[0]!.patch.patch)!.hunks).toHaveLength(28);
  expect(undrawableFile(result.read)).toBeNull();
  checkFaithful(decoded);

  // Non-UTF8 payloads in diff, mail, and show forms fall back at the byte decoder.
  const latin1Hunk = Buffer.concat([
    Buffer.from("diff --git a/caf.txt b/caf.txt\n--- a/caf.txt\n+++ b/caf.txt\n@@ -1 +1 @@\n-caf"),
    Buffer.from([0xe9]),
    Buffer.from("\n+caf"),
    Buffer.from([0xe8]),
    Buffer.from("\n"),
  ]);
  for (const [label, bytes] of [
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
  ] as const) {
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
