/**
 * A `.patch` or `.diff` file read into the files it changes, so the Files
 * view's cards can draw it. Takes four closed-grammar forms:
 *
 * - `git diff`: `diff --git` sections with git's extended headers, a
 *   `---`/`+++` pair and hunks, or a binary record;
 * - `git log -p` and `git show`: git's default commit header (`commit`,
 *   Author, Date, the message indented four spaces, optional Notes), then its sections;
 * - `git format-patch`: mails from a `From <sha>` line with From, Date and
 *   Subject, plain 7bit or 8bit text, the message, an optional `---`
 *   and diffstat, then sections and git's signature;
 * - `diff -u` / `diff -r` of one or more text files.
 *
 * The diff view shows only what it can show faithfully. Every hunk must hold
 * exactly the lines its header counts, and every file header must be whole;
 * anything else reads as `{ ok: false, reason }` and the opener shows the
 * file as text with that reason.
 */
import type { FilePatch } from "./change.ts";
import { quotedPath } from "./quoted-path.ts";
import type { ChangeFile } from "./review.ts";

/** Cards drawn at most; the rest are counted, and the file opens as text to read them. */
export const MAX_PATCH_FILES = 1000;
/** A file's patch past this many characters shows as too large, as the Files view caps one. */
export const MAX_FILE_PATCH_CHARS = 1_500_000;
/** Header values are cut to this before decoding, so no header costs more than a line. */
const MAX_HEADER_CHARS = 2000;
/** Longest `diff --git` line whose two sides are worth aligning; a longer one leans on its `---`/`+++`. */
const MAX_ALIGN = 4096;

export type PatchFileEntry = {
  /**
   * Unique within the file, and the same across re-reads while the file keeps
   * its place among those of its path: `<occurrence>:<path>`, the occurrence
   * counting from 1 across every commit.
   */
  key: string;
  file: ChangeFile;
  patch: FilePatch;
};

export type PatchFileCommit = {
  /** The commit's hash, from a `From <sha>` mail line or a `commit <sha>` line. */
  id: string | null;
  subject: string | null;
  /** The author as the header writes it, and the name alone, for display. */
  author: string | null;
  authorName: string | null;
  date: string | null;
  files: PatchFileEntry[];
};

export type PatchFile = {
  commits: PatchFileCommit[];
  /** Files drawn, and files past `MAX_PATCH_FILES` left out. */
  files: number;
  omitted: number;
  additions: number;
  deletions: number;
};

export type PatchRead = { ok: true; read: PatchFile } | { ok: false; reason: string };

/** Lines that only a diff holds. */
const DIFF_LINE = /^(?:diff |--- |\+\+\+ |@@ |Binary files |GIT binary patch$|Index: |Only in )/;
const MAIL_START = /^From ([0-9a-f]{40}(?:[0-9a-f]{24})?) Mon Sep 17 00:00:00 2001$/;
const LOG_START = /^commit ([0-9a-f]{7,64})(?: \(.+\))?$/;
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const MAIL_FIELD = /^([A-Za-z][A-Za-z0-9-]*):(.*)$/;
/** A diff -r command line before a file's `---`/`+++` pair. */
const DIFF_COMMAND = /^diff -(?!-git |-cc |-combined )\S+ \S/;
/** Combined merge diffs, which the diff view never draws. */
const COMBINED_DIFF = /^(?:diff --cc |diff --combined |@@@)/;
/** A git version line following a trimmed `--` mail signature. */
const GIT_VERSION_LINE = /^\d+(?:\.\d+)+/;
/** Lines a commit message may not hold before its `---` line: they read as part of a patch. */
const PATCH_LIKE =
  /^(?:diff (?:--git |-\S)|@@ -\d|Only in |Binary files |Index: |GIT binary patch$|Submodule |Common subdirectories: )/;
const SUBMODULE = "is a submodule log, which the diff view doesn't draw";

class Malformed extends Error {
  readonly line: number;
  constructor(line: number, why: string) {
    super(why);
    this.line = line;
  }
}

export function readPatchFile(text: string): PatchRead {
  try {
    const read = new Parser(splitLines(text)).run();
    if (read.files + read.omitted === 0) return { ok: false, reason: "This file holds no diff." };
    return { ok: true, read };
  } catch (error) {
    if (error instanceof Malformed) {
      return {
        ok: false,
        reason:
          error.line < 0 ? "This file holds no diff." : `Line ${error.line + 1} ${error.message}.`,
      };
    }
    return { ok: false, reason: "The diff view couldn't read this file." };
  }
}

/**
 * Lines split on `\n` only. A CRLF file (its first line ends in `\r`) loses
 * one trailing `\r` per line; any other `\r` is the line's content.
 */
function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines[0]?.endsWith("\r")) {
    for (let index = 0; index < lines.length; index++) {
      if (lines[index]!.endsWith("\r")) lines[index] = lines[index]!.slice(0, -1);
    }
  }
  return lines;
}

type Draft = {
  start: number;
  end: number;
  git: boolean;
  gitOld: string | null;
  gitNew: string | null;
  srcPrefix: string | null;
  dstPrefix: string | null;
  oldName: string | null;
  newName: string | null;
  renameFrom: string | null;
  renameTo: string | null;
  copied: boolean;
  added: boolean;
  deleted: boolean;
  binary: boolean;
  described: boolean;
  hunks: number;
  additions: number;
  deletions: number;
};

type HunkRange = { oldStart: number; oldEnd: number; nextStart: number; nextEnd: number };
type EofState = { old: boolean; next: boolean };

function newDraft(start: number, git: boolean): Draft {
  return {
    start,
    end: start + 1,
    git,
    gitOld: null,
    gitNew: null,
    srcPrefix: null,
    dstPrefix: null,
    oldName: null,
    newName: null,
    renameFrom: null,
    renameTo: null,
    copied: false,
    added: false,
    deleted: false,
    binary: false,
    described: false,
    hunks: 0,
    additions: 0,
    deletions: 0,
  };
}

function emptyCommit(): PatchFileCommit {
  return { id: null, subject: null, author: null, authorName: null, date: null, files: [] };
}

class Parser {
  private readonly lines: string[];
  private at = 0;
  private readonly commits: PatchFileCommit[] = [];
  private commit: PatchFileCommit = emptyCommit();
  private readonly seen = new Map<string, number>();
  private kept = 0;
  private omitted = 0;
  private additions = 0;
  private deletions = 0;

  constructor(lines: string[]) {
    this.lines = lines;
  }

  private now(): string | undefined {
    return this.lines[this.at];
  }

  private fail(why: string, at = this.at): never {
    throw new Malformed(at, why);
  }

  private atEnd(): boolean {
    for (let index = this.at; index < this.lines.length; index++) {
      if (this.lines[index] !== "") return false;
    }
    return true;
  }

  private pushCommit(): void {
    if (this.commit.files.length > 0) this.commits.push(this.commit);
  }

  private startsFileHeader(at = this.at): boolean {
    return (
      (this.lines[at] ?? "").startsWith("--- ") &&
      (this.lines[at + 1] ?? "").startsWith("+++ ") &&
      (this.lines[at + 2] ?? "").startsWith("@@ ")
    );
  }

  private stray(): never {
    const line = this.now() ?? "";
    if (line.startsWith("Binary files "))
      this.fail("is a binary record outside a git diff, which the diff view doesn't draw");
    if (line.startsWith("Submodule ")) this.fail(SUBMODULE);
    if (/^[-+ ]/.test(line)) this.fail("continues a hunk past the lines its header counts");
    this.fail("isn't part of any file the diff view knows");
  }

  private checkNames(line: string, at = this.at): void {
    for (const [quoted] of line.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
      const error = validateQuotedName(quoted);
      if (error !== null) this.fail(error, at);
    }
  }

  private checkLabel(label: string, at: number): void {
    this.checkNames(label, at);
    const quoted = /^"(?:[^"\\]|\\.)*"/.exec(label);
    if (quoted && label.length > quoted[0].length && label[quoted[0].length] !== "\t")
      this.fail("has a quoted name followed by more text, which leaves the name unclear", at);
  }

  private checkBinaryNames(line: string, names: string): void {
    this.checkNames(line);
    const pair = line.slice("Binary files ".length, -" differ".length);
    const old = pair.split(" and ")[0]!;
    const next = pair.slice(pair.lastIndexOf(" and ") + 5);
    const agrees =
      (old === "/dev/null" || names.startsWith(`${old} `)) &&
      (next === "/dev/null" || names.endsWith(` ${next}`));
    if (!agrees)
      this.fail("names other files than its diff --git line, so which file changed is unclear");
  }

  run(): PatchFile {
    while (this.now()?.trim() === "") this.at++;
    const first = this.now();
    if (first === undefined || !this.lines.some((line) => DIFF_LINE.test(line)))
      this.fail("holds no diff", -1);
    if (MAIL_START.test(first)) {
      while (!this.atEnd()) this.readMail();
    } else if (LOG_START.test(first)) {
      while (!this.atEnd()) this.readCommit();
    } else if (first.startsWith("diff --git ")) {
      this.readGitSections(() => false);
      this.pushCommit();
    } else if (first.startsWith("--- ") || DIFF_COMMAND.test(first)) {
      this.readPlainFiles();
      this.pushCommit();
    } else {
      this.failStart(first);
    }
    return {
      commits: this.commits,
      files: this.kept,
      omitted: this.omitted,
      additions: this.additions,
      deletions: this.deletions,
    };
  }

  private failStart(first: string): never {
    if (first.startsWith("Only in "))
      this.fail("names a file only one side has (Only in), which the diff view can't show");
    if (first.startsWith("Binary files "))
      this.fail("is a binary record outside a git diff, which the diff view doesn't draw");
    if (first.startsWith("@@")) this.fail("starts a hunk outside any file");
    if (first.startsWith("Submodule ")) this.fail(SUBMODULE);
    this.fail(
      "isn't the start of a git diff, git log, git format-patch or diff -u, the forms the diff view draws",
    );
  }

  // ── git log -p / git show ───────────────────────────────────────────

  private readCommit(): void {
    const start = this.at;
    const match = LOG_START.exec(this.now() ?? "");
    if (!match) this.fail("isn't git log's commit line");
    const commit = emptyCommit();
    commit.id = match[1]!;
    this.at++;
    let isMerge = false;
    if (this.now()?.startsWith("Merge: ")) {
      isMerge = true;
      this.at++;
    }
    commit.author = this.expectLogField("Author");
    commit.authorName = nameOf(commit.author);
    commit.date = this.expectLogField("Date");
    if (this.now() !== "") this.fail("isn't part of git log's default commit header");
    this.at++;
    while (this.now()?.startsWith("    ")) {
      commit.subject ??= cap(this.now()!.trim());
      this.at++;
    }
    if (this.now() === "") this.at++;
    this.skipLogNotes();
    if (/^diff --(?:cc|combined) /.test(this.now() ?? ""))
      this.fail("is part of a combined merge diff, which the diff view can't show");
    if (!this.now()?.startsWith("diff --git ")) {
      if (isMerge && this.skipCleanMerge()) return;
      this.fail("starts a commit with no files, which the diff view can't show", start);
    }
    this.commit = commit;
    // A commit ends at a blank line before the next commit line.
    this.readGitSections(() => this.now() === "" && LOG_START.test(this.lines[this.at + 1] ?? ""));
    if (this.now() === "") this.at++;
    this.pushCommit();
  }

  /** git show's notes: a Notes: or Notes (ref): line, its text indented, then a blank line. */
  private skipLogNotes(): void {
    while (/^Notes(?: \(.+\))?:$/.test(this.now() ?? "")) {
      this.at++;
      while (this.now()?.startsWith("    ")) this.at++;
      if (this.now() === "") this.at++;
    }
  }

  /** Clean merge commits in `git log -p` omit diffs entirely; advance to the next commit or EOF. */
  private skipCleanMerge(): boolean {
    while (this.now() === "") this.at++;
    return this.atEnd() || LOG_START.test(this.now() ?? "");
  }

  private expectLogField(name: "Author" | "Date"): string {
    const prefix = `${name}: `;
    const line = this.now();
    if (!line?.startsWith(prefix))
      this.fail(`isn't git log's default ${name} line, which the diff view needs`);
    this.at++;
    return cap(line.slice(prefix.length).trim());
  }

  // ── git format-patch ────────────────────────────────────────────────

  private readMail(): void {
    const start = this.at;
    const match = MAIL_START.exec(this.now() ?? "");
    if (!match) this.fail("isn't the From line that starts a format-patch mail");
    this.at++;
    const fields = this.readMailHeader(start);
    this.readMailMessage(start);
    if (!this.now()?.startsWith("diff --git "))
      this.fail("starts a mail with no files, which the diff view can't show", start);
    const author = decodeWords(fields.get("from")!);
    const subject = decodeWords(fields.get("subject")!).replace(/^\[[^\]]*\]\s*/, "") || null;
    this.commit = {
      id: match[1]!,
      subject,
      author,
      authorName: nameOf(author),
      date: fields.get("date") ?? null,
      files: [],
    };
    this.readGitSections(
      () =>
        this.now() === "-- " ||
        this.now() === "--" ||
        this.now() === "" ||
        this.now()?.startsWith("base-commit: ") === true,
    );
    this.readMailEnd();
    this.pushCommit();
  }

  private readMailHeader(start: number): Map<string, string> {
    const fields = new Map<string, string>();
    let last: string | null = null;
    while (this.now() !== undefined && this.now() !== "") {
      const line = this.now()!;
      const field = MAIL_FIELD.exec(line);
      if (field) {
        last = this.recordMailField(fields, field[1]!.toLowerCase(), field[2]!.trim());
      } else if (/^[ \t]+\S/.test(line)) {
        if (last !== null) fields.set(last, cap(`${fields.get(last)} ${line.trim()}`));
      } else {
        this.fail("isn't part of the mail's header");
      }
      this.at++;
    }
    for (const name of ["from", "date", "subject"]) {
      if (!fields.has(name))
        this.fail(`starts a mail with no ${name[0]!.toUpperCase()}${name.slice(1)} line`, start);
    }
    if (this.now() === undefined) this.fail("ends the mail before its message", start);
    this.at++;
    return fields;
  }

  private recordMailField(fields: Map<string, string>, name: string, value: string): string {
    if (name === "content-transfer-encoding" && !/^(?:7bit|8bit)$/i.test(value))
      this.fail(`encodes its text as ${value}, which the diff view doesn't decode`);
    if (name === "content-type" && !/^text\/plain\b/i.test(value))
      this.fail("is a MIME mail with parts, which the diff view doesn't read");
    fields.set(name, cap(value));
    return name;
  }

  /** git mailinfo reads From, Date and Subject anywhere in the body's leading block as the author's. */
  private checkOverrides(): void {
    let at = this.at;
    while (this.lines[at] === "") at++;
    for (; at < this.lines.length && this.lines[at] !== ""; at++) {
      if (/^(?:from|date|subject):/i.test(this.lines[at]!))
        this.fail(
          "overrides the mail's header in its body, which the diff view doesn't follow",
          at,
        );
    }
  }

  /** Where the mail's message and diffstat end: its first file, next mail, or signature. */
  private mailMessageEnd(): number {
    let end = this.at;
    while (end < this.lines.length && !this.lines[end]!.startsWith("diff --git ")) {
      if (MAIL_START.test(this.lines[end]!) || this.lines[end] === "-- ") break;
      end++;
    }
    return end;
  }

  /** The `---` line between the message and its diffstat, before `end`; -1 when there is none. */
  private mailSeparator(end: number): number {
    let separator = end - 1;
    while (
      separator >= this.at &&
      (this.lines[separator] === "" || this.lines[separator]!.startsWith(" "))
    ) {
      separator--;
    }
    return separator < this.at || this.lines[separator] !== "---" ? -1 : separator;
  }

  private readMailMessage(start: number): void {
    this.checkOverrides();
    const end = this.mailMessageEnd();
    const separator = this.mailSeparator(end);
    const messageEnd = separator < 0 ? end : separator;
    for (; this.at < messageEnd; this.at++) {
      if (COMBINED_DIFF.test(this.now()!))
        this.fail("is part of a combined merge diff, which the diff view doesn't draw");
      if (PATCH_LIKE.test(this.now()!) || this.startsFileHeader())
        this.fail("reads as part of a patch inside the mail's message, before its --- line");
    }
    if (separator < 0) {
      if (!this.now()?.startsWith("diff --git "))
        this.fail("starts a mail with no files, which the diff view can't show", start);
      if (this.lines[this.at - 1] !== "")
        this.fail("reads as part of a patch inside the mail's message, before its --- line");
      return;
    }
    for (let index = separator + 1; index < end; index++) {
      if (COMBINED_DIFF.test(this.lines[index]!))
        this.fail("is part of a combined merge diff, which the diff view doesn't draw", index);
    }
    this.at = end;
  }

  /** After a mail's last file: `base-commit:` lines, git's signature, then blank lines. */
  private readMailEnd(): void {
    while (
      this.now() === "" ||
      /^(?:base-commit|prerequisite-patch-id): \S+$/.test(this.now() ?? "")
    ) {
      this.at++;
    }
    // git's signature; an editor may have trimmed its trailing space, which counts only before git's version line.
    if (this.now() === "-- " || this.now() === "--") {
      const sigLine = this.at;
      const trimmed = this.now() === "--";
      this.at++;
      const version = this.now();
      if (version === undefined || version === "")
        this.fail("ends git's signature without its version line");
      if (trimmed && !GIT_VERSION_LINE.test(version))
        this.fail("reads as a hunk line, but no file's hunk holds it", sigLine);
      if (
        /^[+-]/.test(version) ||
        DIFF_LINE.test(version) ||
        PATCH_LIKE.test(version) ||
        COMBINED_DIFF.test(version)
      )
        this.fail("reads as a hunk line, but no file's hunk holds it");
      this.at++;
    }
    while (this.now() === "") this.at++;
    if (this.now() !== undefined && !MAIL_START.test(this.now()!))
      this.fail("follows a mail's last file but starts no mail");
  }

  // ── diff --git sections ─────────────────────────────────────────────

  private readGitSections(ends: () => boolean): void {
    while (!this.atEnd() && !ends()) {
      if (!this.now()!.startsWith("diff --git ")) this.stray();
      this.readGitSection();
    }
  }

  private readGitSection(): void {
    const start = this.at;
    const names = this.now()!.slice("diff --git ".length);
    this.checkNames(names);
    const draft = newDraft(start, true);
    const sides = splitGitPaths(names);
    if (sides) [draft.gitOld, draft.gitNew, draft.srcPrefix, draft.dstPrefix] = sides;
    this.at++;
    this.readExtendedHeader(draft);
    const line = this.now() ?? "";
    if (/^Binary files .+ differ$/.test(line)) {
      this.checkBinaryNames(line, names);
      draft.binary = true;
      draft.end = ++this.at;
    } else if (line === "GIT binary patch") {
      draft.binary = true;
      this.readBinaryBody();
      draft.end = this.at;
    } else if (line.startsWith("--- ")) {
      this.readFileBody(draft);
    } else if (!draft.described) {
      this.fail("has a diff --git line with no change after it", start);
    } else {
      draft.end = this.at;
    }
    this.keep(draft);
  }

  private readExtendedHeader(draft: Draft): void {
    let renaming: "rename" | "copy" | null = null;
    let renamed = false;
    for (;;) {
      const line = this.now() ?? "";
      const outcome = this.stepExtendedHeader(line, draft, renaming, renamed);
      if (outcome === null) break;
      renaming = outcome.renaming;
      renamed = outcome.renamed;
      this.at++;
    }
    if (renaming !== null) this.fail(`has a ${renaming} from line with no to line`);
    if (draft.added && draft.deleted)
      this.fail("says its file is both new and deleted", draft.start);
    const movedFrom = draft.renameFrom !== null || draft.renameTo !== null;
    if (draft.deleted && movedFrom)
      this.fail("says its file is both deleted and renamed or copied", draft.start);
    if (draft.added && movedFrom)
      this.fail("says its file is both new and renamed or copied", draft.start);
  }

  private stepExtendedHeader(
    line: string,
    draft: Draft,
    renaming: "rename" | "copy" | null,
    renamed: boolean,
  ): { renaming: "rename" | "copy" | null; renamed: boolean } | null {
    if (/^index [0-9a-f]+\.\.[0-9a-f]+(?: [0-7]{6})?$/.test(line)) return { renaming, renamed };
    if (/^new file mode [0-7]{6}$/.test(line)) {
      draft.added = true;
      draft.described = true;
      return { renaming, renamed };
    }
    if (/^deleted file mode [0-7]{6}$/.test(line)) {
      draft.deleted = true;
      draft.described = true;
      return { renaming, renamed };
    }
    if (/^(?:rename|copy) from /.test(line)) {
      if (renamed) this.fail("renames or copies its file twice in one section");
      this.checkNames(line);
      const isCopy = line.startsWith("copy");
      draft.renameFrom = quotedPath(line.slice(isCopy ? 10 : 12));
      if (isCopy) draft.copied = true;
      draft.described = true;
      return { renaming: isCopy ? "copy" : "rename", renamed };
    }
    if (/^(?:rename|copy) to /.test(line)) {
      if (renaming === null || !line.startsWith(renaming))
        this.fail(`has a ${line.split(" ")[0]} to line with no from line`);
      this.checkNames(line);
      draft.renameTo = quotedPath(line.slice(renaming === "copy" ? 8 : 10));
      draft.described = true;
      return { renaming: null, renamed: true };
    }
    if (/^(?:(?:old|new) mode [0-7]{6}|(?:dis)?similarity index \d+%)$/.test(line)) {
      draft.described = true;
      return { renaming, renamed };
    }
    return null;
  }

  /** `literal`/`delta` blocks of base85 lines, each closed by a blank line: the forward one, then maybe the reverse. */
  private readBinaryBody(): void {
    this.at++;
    for (let block = 0; block < 2; block++) {
      if (!/^(?:literal|delta) \d+$/.test(this.now() ?? "")) {
        if (block === 0) this.fail("starts a binary patch without its literal or delta line");
        return;
      }
      this.at++;
      while (/^[A-Za-z][!-~]*$/.test(this.now() ?? "")) this.at++;
      if (this.now() !== "") this.fail("breaks off a binary patch");
      this.at++;
    }
  }

  // ── diff -u ─────────────────────────────────────────────────────────

  private readPlainFiles(): void {
    while (!this.atEnd()) {
      if (COMBINED_DIFF.test(this.now()!))
        this.fail("is part of a combined merge diff, which the diff view doesn't draw");
      if (DIFF_COMMAND.test(this.now()!)) this.at++;
      if (this.now()?.startsWith("Only in "))
        this.fail("names a file only one side has (Only in), which the diff view can't show");
      if (this.now()?.startsWith("Binary files "))
        this.fail("is a binary record between diff -u files, which the diff view doesn't draw");
      if (!this.now()?.startsWith("--- ")) this.stray();
      const draft = newDraft(this.at, false);
      this.readFileBody(draft);
      this.keep(draft);
    }
  }

  // ── A file's `---`/`+++` pair and hunks ─────────────────────────────

  private readFileBody(draft: Draft): void {
    const start = this.at;
    const oldLine = this.now()!;
    const newLine = this.lines[start + 1];
    if (!newLine?.startsWith("+++ ")) this.fail("starts a file header without its +++ line");
    const oldRaw = oldLine.slice(4);
    const newRaw = newLine.slice(4);
    this.checkLabel(oldRaw, start);
    this.checkLabel(newRaw, start);
    const oldName = headerName(oldRaw);
    const newName = headerName(newRaw);
    if (oldName === "") this.fail("names no file, so the diff view can't be sure of it", start);
    if (newName === "") this.fail("names no file, so the diff view can't be sure of it", start + 1);
    const sides = { added: oldName === "/dev/null", deleted: newName === "/dev/null" };
    if (sides.added && sides.deleted) this.fail("names /dev/null on both sides");
    if (draft.git) {
      if (draft.added && !sides.added) this.fail("says its file is new but --- names a file");
      if (draft.deleted && !sides.deleted)
        this.fail("says its file is deleted but +++ names a file", start + 1);
    }
    draft.oldName = oldName;
    draft.newName = newName;
    this.at += 2;
    if (!HUNK.test(this.now() ?? "")) this.fail("has a file header with no hunk after it", start);
    this.readHunks(draft, sides);
    draft.end = this.at;
  }

  private readHunks(draft: Draft, sides: { added: boolean; deleted: boolean }): void {
    let last: HunkRange | null = null;
    const eof: EofState = { old: false, next: false };
    while (this.now()?.startsWith("@@")) {
      const range = this.parseHunkHeader(sides, last, eof);
      last = range;
      draft.hunks++;
      this.readHunkBody(draft, range.oldEnd - range.oldStart, range.nextEnd - range.nextStart, eof);
    }
  }

  private parseHunkHeader(
    sides: { added: boolean; deleted: boolean },
    last: HunkRange | null,
    eof: EofState,
  ): HunkRange {
    const hunk = HUNK.exec(this.now()!);
    if (!hunk) this.fail("has a hunk header the diff view can't read");
    const oldStart = Number(hunk[1]);
    const oldCount = hunk[2] === undefined ? 1 : Number(hunk[2]);
    const nextStart = Number(hunk[3]);
    const nextCount = hunk[4] === undefined ? 1 : Number(hunk[4]);
    const range: HunkRange = {
      oldStart,
      oldEnd: oldStart + oldCount,
      nextStart,
      nextEnd: nextStart + nextCount,
    };
    if (sides.added && range.oldEnd !== 0) this.fail("adds a file but its hunk reads old lines");
    if (sides.deleted && range.nextEnd !== 0)
      this.fail("deletes a file but its hunk writes new lines");
    if (last !== null) checkHunkOrder(range, last, eof, this.at);
    return range;
  }

  private readHunkBody(draft: Draft, oldCount: number, nextCount: number, eof: EofState): void {
    const header = this.at++;
    const left = { old: oldCount, next: nextCount };
    while (left.old > 0 || left.next > 0) {
      const line = this.now();
      if (line === undefined) this.fail("ends before the lines its hunk header counts", header);
      this.consumeHunkLine(line, left, draft, header);
      this.at++;
      if (this.now()?.startsWith("\\")) this.consumeMarker(line, left, eof);
    }
  }

  private consumeHunkLine(
    line: string,
    left: { old: number; next: number },
    draft: Draft,
    header: number,
  ): void {
    if (line === "" || line === "\r" || line.startsWith(" ")) {
      // Drawn as the context line it stands for, so the drawn lines match the header's counts.
      if (line === "") this.lines[this.at] = " ";
      else if (line === "\r") this.lines[this.at] = " \r";
      left.old--;
      left.next--;
    } else if (line.startsWith("-")) {
      // Counts that run into the next file's header would draw that file's lines as this one's.
      if (this.startsFileHeader())
        this.fail("is a hunk whose counts run into the next file's --- / +++ header", header);
      left.old--;
      draft.deletions++;
    } else if (line.startsWith("+")) {
      left.next--;
      draft.additions++;
    } else if (line.startsWith("\\")) {
      this.fail("is a no-newline marker with no line above it to mark");
    } else {
      this.fail("breaks off the hunk above it");
    }
    if (left.old < 0 || left.next < 0)
      this.fail("holds more lines than its hunk header counts", header);
  }

  private consumeMarker(line: string, left: { old: number; next: number }, eof: EofState): void {
    const oldSide = !line.startsWith("+");
    const nextSide = !line.startsWith("-");
    if ((oldSide && left.old > 0) || (nextSide && left.next > 0))
      this.fail("places a no-newline marker before the last line on its side");
    if (!/^\\ \S/.test(this.now()!)) this.fail("is a \\ line git doesn't write");
    this.at++;
    if (oldSide) eof.old = true;
    if (nextSide) eof.next = true;
  }

  // ── Emitting cards ──────────────────────────────────────────────────

  private keep(draft: Draft): void {
    const paths = pathsOf(draft);
    if (paths.every((path) => path === null))
      this.fail("has a diff --git line that names no files", draft.start);
    if (paths.some((path) => path?.includes("\0")))
      this.fail("names a file with a NUL character, which no file name holds", draft.start);
    this.additions += draft.additions;
    this.deletions += draft.deletions;
    if (this.kept >= MAX_PATCH_FILES) {
      this.omitted++;
      return;
    }
    const entry = toEntry(draft, paths, this.lines);
    const seen = (this.seen.get(entry.file.path) ?? 0) + 1;
    this.seen.set(entry.file.path, seen);
    entry.key = `${seen}:${entry.file.path}`;
    this.commit.files.push(entry);
    this.kept++;
  }
}

function checkHunkOrder(range: HunkRange, last: HunkRange, eof: EofState, at: number): void {
  if (
    range.oldStart < last.oldEnd ||
    range.nextStart < last.nextEnd ||
    range.oldStart <= last.oldStart ||
    range.nextStart <= last.nextStart
  ) {
    throw new Malformed(at, "starts a hunk inside or before the hunk above it");
  }
  // An empty range's start names the line it anchors after. The previous
  // hunk's end is one past the line marked as EOF.
  if ((eof.old && range.oldEnd >= last.oldEnd) || (eof.next && range.nextEnd >= last.nextEnd)) {
    throw new Malformed(at, "starts a hunk past a no-newline marker on the same side");
  }
}

// ── Path resolution & quoting ───────────────────────────────────────────

const NAMED_ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  '"': 34,
  "\\": 92,
};

/** Validate a C-quoted name: valid git escapes and UTF-8 bytes; returns error reason or null. */
function validateQuotedName(quoted: string): string | null {
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const body = quoted.slice(1, -1);
  for (let index = 0; index < body.length; index++) {
    if (body[index] !== "\\") {
      const point = String.fromCodePoint(body.codePointAt(index)!);
      for (const byte of encoder.encode(point)) bytes.push(byte);
      index += point.length - 1;
    } else if (/^[0-7]{3}$/.test(body.slice(index + 1, index + 4))) {
      bytes.push(Number.parseInt(body.slice(index + 1, index + 4), 8));
      index += 3;
    } else {
      const escaped = NAMED_ESCAPES[body[index + 1] ?? ""];
      if (escaped === undefined) return "has a quoted name with an escape git doesn't write";
      bytes.push(escaped);
      index++;
    }
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
    return null;
  } catch {
    return "names a file whose bytes aren't UTF-8 text";
  }
}

const stripPrefix = (path: string | null, prefix: string | null) =>
  path !== null && prefix !== null && path !== "/dev/null" && path.startsWith(prefix)
    ? path.slice(prefix.length)
    : path;

/** The file's old and new paths, `/dev/null` for a side that does not exist. */
function pathsOf(draft: Draft): [string | null, string | null] {
  if (draft.git) {
    return [
      draft.renameFrom ?? stripPrefix(draft.oldName ?? draft.gitOld, draft.srcPrefix),
      draft.renameTo ?? stripPrefix(draft.newName ?? draft.gitNew, draft.dstPrefix),
    ];
  }
  // A plain diff names files as given; git's a/ b/ prefixes go only when each side carries its own.
  const { oldName, newName } = draft;
  const prefixed =
    (oldName === "/dev/null" || !!oldName?.startsWith("a/")) &&
    (newName === "/dev/null" || !!newName?.startsWith("b/")) &&
    !(oldName === "/dev/null" && newName === "/dev/null");
  return prefixed ? [stripPrefix(oldName, "a/"), stripPrefix(newName, "b/")] : [oldName, newName];
}

function kindOf(draft: Draft, oldPath: string | null, newPath: string | null): ChangeFile["kind"] {
  if (draft.added || oldPath === "/dev/null") return "added";
  if (draft.deleted || newPath === "/dev/null") return "deleted";
  if (draft.renameFrom === null || draft.renameTo === null) return "modified";
  return draft.copied ? "copied" : "renamed";
}

function toEntry(
  draft: Draft,
  [oldPath, newPath]: [string | null, string | null],
  lines: string[],
): PatchFileEntry {
  const kind = kindOf(draft, oldPath, newPath);
  const path = (kind === "deleted" ? oldPath : newPath) ?? oldPath ?? newPath!;
  const previousPath = kind === "renamed" || kind === "copied" ? draft.renameFrom : null;
  // No hunks (binary, a pure rename, a mode change) leaves nothing for Pierre: the card says why.
  let patch =
    draft.binary || draft.hunks === 0 ? "" : `${lines.slice(draft.start, draft.end).join("\n")}\n`;
  const truncated = patch.length > MAX_FILE_PATCH_CHARS;
  if (truncated) patch = "";
  return {
    key: "",
    file: {
      path,
      kind,
      previousPath,
      additions: draft.additions,
      deletions: draft.deletions,
      binary: draft.binary,
    },
    patch: { path, kind, previousPath, patch, truncated },
  };
}

/**
 * Both sides of a `diff --git` line and their prefixes: `a/`/`b/`, the
 * mnemonic `c/`/`w/`/`i/`/`o/`, `--src-prefix`/`--dst-prefix`, or none with
 * `--no-prefix`. Unquoted sides may hold spaces, so the split is the one
 * where both sides name the same file once their first segments go; a
 * rename names itself on its own lines. Null when no split works.
 */
function splitGitPaths(
  rest: string,
): [string | null, string | null, string | null, string | null] | null {
  const sides = splitQuoted(rest) ?? alignSides(rest);
  if (!sides) return null;
  const [old, next] = sides;
  if (old === next) return [old, next, null, null];
  const oldSlash = old.indexOf("/");
  const nextSlash = next.indexOf("/");
  if (oldSlash > 0 && nextSlash > 0 && old.slice(oldSlash + 1) === next.slice(nextSlash + 1))
    return [old, next, old.slice(0, oldSlash + 1), next.slice(0, nextSlash + 1)];
  if (old.startsWith("a/") && next.startsWith("b/")) return [old, next, "a/", "b/"];
  return [old, next, null, null];
}

/** Sides when either is C-quoted. */
function splitQuoted(rest: string): [string, string] | null {
  if (rest.startsWith('"')) {
    const end = closingQuote(rest);
    if (end < 0 || rest[end + 1] !== " ") return null;
    return [quotedPath(rest.slice(0, end + 1)), quotedPath(rest.slice(end + 2))];
  }
  if (rest.endsWith('"')) {
    const open = rest.lastIndexOf(' "');
    if (open > 0) return [rest.slice(0, open), quotedPath(rest.slice(open + 1))];
  }
  return null;
}

/** Unquoted sides split at the space where they name the same file, or at ` b/` for a rename. */
function alignSides(rest: string): [string, string] | null {
  if (rest.length <= MAX_ALIGN) {
    for (let space = rest.indexOf(" "); space > 0; space = rest.indexOf(" ", space + 1)) {
      const old = rest.slice(0, space);
      const next = rest.slice(space + 1);
      if (old === next) return [old, next];
      const oldSlash = old.indexOf("/");
      const nextSlash = next.indexOf("/");
      if (
        oldSlash > 0 &&
        nextSlash > 0 &&
        old.length - oldSlash === next.length - nextSlash &&
        old.slice(oldSlash) === next.slice(nextSlash)
      ) {
        return [old, next];
      }
    }
  }
  const split = rest.indexOf(" b/");
  return split > 0 ? [rest.slice(0, split), rest.slice(split + 1)] : null;
}

/** A `---`/`+++` path, without `diff -u`'s timestamp after a tab. */
function headerName(value: string): string {
  if (value.startsWith('"')) {
    const end = closingQuote(value);
    if (end > 0) return quotedPath(value.slice(0, end + 1));
  }
  // Before a tab, the name is exact: git ends a name with trailing spaces in one.
  const tab = value.indexOf("\t");
  return tab < 0 ? value.trimEnd() : value.slice(0, tab);
}

function closingQuote(text: string): number {
  for (let index = 1; index < text.length; index++) {
    if (text[index] === "\\") index++;
    else if (text[index] === '"') return index;
  }
  return -1;
}

// ── Header text decoding ────────────────────────────────────────────────

const cap = (value: string) =>
  value.length > MAX_HEADER_CHARS ? `${value.slice(0, MAX_HEADER_CHARS)}…` : value;

/** `Name <email>` as the name alone. */
function nameOf(author: string | null): string | null {
  if (author === null) return null;
  const open = author.lastIndexOf("<");
  return (open > 0 && author.endsWith(">") ? author.slice(0, open).trimEnd() : author) || author;
}

const ENCODED_WORD = /=\?([^?\s]+)\?([qQbB])\?([^?\s]*)\?=/g;

/**
 * RFC 2047 encoded words (`=?UTF-8?q?...?=`), as format-patch writes a
 * non-ASCII name or subject. Words separated only by whitespace join, and
 * their bytes decode together, so a character split across a fold survives.
 */
function decodeWords(value: string): string {
  let out = "";
  let run: { charset: string; bytes: number[] } | null = null;
  let at = 0;
  const flush = () => {
    if (!run) return;
    try {
      out += new TextDecoder(run.charset).decode(Uint8Array.from(run.bytes));
    } catch {
      out += String.fromCharCode(...run.bytes);
    }
    run = null;
  };
  for (const match of value.matchAll(ENCODED_WORD)) {
    const gap = value.slice(at, match.index);
    if (!run || gap.trim() !== "" || run.charset !== match[1]!.toLowerCase()) {
      flush();
      out += gap;
    }
    run ??= { charset: match[1]!.toLowerCase(), bytes: [] };
    run.bytes.push(...wordBytes(match[2]!, match[3]!));
    at = match.index + match[0].length;
  }
  flush();
  return out + value.slice(at);
}

function wordBytes(encoding: string, data: string): number[] {
  if (encoding.toLowerCase() === "b") {
    try {
      return Array.from(atob(data), (char) => char.charCodeAt(0));
    } catch {
      return [];
    }
  }
  const bytes: number[] = [];
  for (let index = 0; index < data.length; index++) {
    const char = data[index]!;
    const hex = char === "=" ? data.slice(index + 1, index + 3) : "";
    if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      index += 2;
    } else {
      bytes.push(char === "_" ? 0x20 : char.charCodeAt(0));
    }
  }
  return bytes;
}
