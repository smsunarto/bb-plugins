import { Context, Effect, Layer } from "effect";
import { posix } from "node:path";
import type { DocumentSource } from "../contract/documents.ts";
import type { DuplicateLine, DuplicateSkill, LineHome } from "../contract/duplicates.ts";
import {
  comparable,
  comparableLines,
  differingLines,
  withoutLine,
} from "../core/duplicate-lines.ts";
import { Catalog } from "./catalog.ts";
import { Documents } from "./documents.ts";
import { attempt, conflict, PluginApi } from "./plugin-api.ts";
import { SourceStore } from "./source/store.ts";

type Text = { home: LineHome; name: string; text: string };

const REMOVED = { outcome: "removed" } as const;
const MISSING = { outcome: "missing" } as const;
const CONFLICT = { outcome: "conflict" } as const;

const PROJECT_FILES = ["AGENTS.md", "CLAUDE.md", ".bb/AGENTS.md"];
/** Skills compared at once, each a round trip to the machine that has the checkout. */
const SKILLS_AT_ONCE = 8;

/** Each line a later text repeats from an earlier one, kept where it came first. */
function repeats(texts: readonly Text[], from: readonly Text[] = texts): DuplicateLine[] {
  const first = new Map<string, Text>();
  const seen = new Map(texts.map((text) => [text, comparableLines(text.text)]));
  for (const [text, lines] of seen)
    for (const key of lines.keys()) if (!first.has(key)) first.set(key, text);
  return from.flatMap((copy) =>
    [...(seen.get(copy) ?? comparableLines(copy.text))].flatMap(([key, text]) => {
      const keep = first.get(key);
      return keep === undefined || keep === copy
        ? []
        : [{ text, keep: keep.home, keepName: keep.name, copy: copy.home, copyName: copy.name }];
    }),
  );
}

const make = Effect.gen(function* () {
  const bb = yield* PluginApi;
  const store = yield* SourceStore;
  const documents = yield* Documents;
  const catalog = yield* Catalog;
  const { source: mine } = store;

  function globalTexts(): Text[] {
    const docs = mine.docs();
    return [
      ...docs
        .filter((doc) => doc.enabled)
        .map((doc): Text => ({
          home: { kind: "doc", id: doc.id },
          name: docs.length === 1 ? "Global AGENTS.md" : doc.name,
          text: doc.body,
        })),
      ...mine
        .rulesState()
        .rules.filter((rule) => rule.enabled)
        .map((rule): Text => ({
          home: { kind: "rule", id: rule.id },
          name: rule.name || "Untitled rule",
          text: rule.instructions,
        })),
    ];
  }

  /** The checkout's own copy of one of your skills, or null when it links to one elsewhere. */
  const skillCopy = Effect.fnUntraced(function* (
    source: DocumentSource,
    directory: string,
    files: readonly string[],
  ) {
    const name = posix.basename(directory);
    const [theirs, ours] = yield* Effect.all(
      [
        documents.readDocument({ ...source, path: `${directory}/SKILL.md` }),
        attempt(() => mine.readFile({ skill: name, path: "SKILL.md" })),
      ],
      { concurrency: "unbounded" },
    );
    // A linked folder is another path to one copy, not a second copy.
    if (ours === null || theirs.sha256 === null || theirs.readOnly !== null) return null;
    return {
      name,
      directory,
      source,
      differing: differingLines(new TextDecoder().decode(ours.bytes), theirs.content),
      files: files.filter((path) => path.startsWith(`${directory}/`)).length,
    } satisfies DuplicateSkill;
  });

  /** The checkout's own skill folders whose name is one of yours. */
  const skillCopies = Effect.fnUntraced(function* (source: DocumentSource) {
    const names = new Set(
      mine
        .skills()
        .filter((skill) => skill.enabled)
        .map((skill) => skill.name),
    );
    const { files } = yield* documents.documentFiles(source);
    const directories = files
      .filter((path) => path.endsWith("/SKILL.md"))
      .map((path) => posix.dirname(path))
      .filter((directory) => names.has(posix.basename(directory)));
    const found = yield* Effect.forEach(
      directories,
      (directory) => skillCopy(source, directory, files),
      { concurrency: SKILLS_AT_ONCE },
    );
    return found.filter((skill) => skill !== null);
  });

  const removeFromFile = Effect.fnUntraced(function* (
    home: Extract<LineHome, { kind: "file" }>,
    text: string,
  ) {
    const file = { ...home.source, path: home.path };
    const read = yield* documents.readDocument(file);
    if (read.readOnly !== null) return yield* conflict(read.readOnly);
    const content = withoutLine(read.content, text);
    if (content === null) return MISSING;
    const { outcome } = yield* documents.saveDocument({
      ...file,
      content,
      expectedSha256: read.sha256,
    });
    return outcome === "written" ? REMOVED : CONFLICT;
  });

  const removeFromDoc = Effect.fnUntraced(function* (id: string, text: string) {
    const doc = mine.docs().find((entry) => entry.id === id);
    const file = yield* attempt(() => mine.readFile({ doc: id }));
    const body = doc === undefined ? null : withoutLine(doc.body, text);
    if (file === null || body === null) return MISSING;
    // Saved the catalog's way, so the change is also published.
    const { outcome } = yield* catalog.changeCatalog({
      op: "saveDoc",
      id,
      body,
      expectedSha256: file.sha256,
    });
    return outcome === "saved" ? REMOVED : CONFLICT;
  });

  const removeFromRule = Effect.fnUntraced(function* (id: string, text: string) {
    const rule = mine.rulesState().rules.find((entry) => entry.id === id);
    const instructions = rule === undefined ? null : withoutLine(rule.instructions, text);
    if (rule === undefined || instructions === null) return MISSING;
    // A rule that said nothing else goes to Recently deleted instead of staying empty.
    const { outcome } = yield* store.changeRule(
      instructions.trim() === ""
        ? { op: "delete", previous: rule }
        : { op: "save", previous: rule, rule: { ...rule, instructions } },
    );
    return outcome === "saved" ? REMOVED : CONFLICT;
  });

  return {
    duplicateLines: Effect.map(store.refresh, () => ({ lines: repeats(globalTexts()) })),

    projectDuplicates: Effect.fnUntraced(function* (source: DocumentSource) {
      const [skills, read] = yield* Effect.all(
        [
          skillCopies(source),
          Effect.forEach(
            PROJECT_FILES,
            (path) =>
              Effect.map(documents.readDocument({ ...source, path }), (file) => ({ path, file })),
            { concurrency: "unbounded" },
          ),
        ],
        { concurrency: "unbounded" },
      );
      const texts = read
        .filter(({ file }) => file.sha256 !== null && file.readOnly === null)
        .map(({ path, file }): Text => ({
          home: { kind: "file", source, path },
          name: path,
          text: file.content,
        }));
      return { lines: repeats([...globalTexts(), ...texts], texts), skills };
    }),

    removeLine: Effect.fnUntraced(function* ({ text, from }: { text: string; from: LineHome }) {
      if (comparable(text) === null) return MISSING;
      yield* store.reload;
      switch (from.kind) {
        case "file":
          return yield* removeFromFile(from, text);
        case "doc":
          return yield* removeFromDoc(from.id, text);
        case "rule":
          return yield* removeFromRule(from.id, text);
      }
    }),

    removeProjectSkill: Effect.fnUntraced(function* ({
      source,
      directory,
    }: {
      source: DocumentSource;
      directory: string;
    }) {
      const name = posix.basename(directory);
      const theirs = yield* documents.readDocument({ ...source, path: `${directory}/SKILL.md` });
      if (theirs.sha256 === null) return null;
      if (theirs.readOnly !== null) return yield* conflict(theirs.readOnly);
      // Only a copy goes this way: without your own, the project would lose the skill.
      if (mine.skill(name) === undefined)
        return yield* conflict(`You have no ${name} skill to keep instead.`);
      yield* attempt(() =>
        bb.sdk.files.remove({
          hostId: source.hostId,
          path: posix.join(source.rootPath, directory),
          rootPath: posix.join(source.rootPath, posix.dirname(directory)),
          recursive: true,
        }),
      );
      return null;
    }),
  };
});

/** Lines and skills that say the same thing twice, and taking the later copy out. */
export class Duplicates extends Context.Service<Duplicates, Effect.Success<typeof make>>()(
  "agent-instructions/server/Duplicates",
) {
  static readonly layer = Layer.effect(Duplicates, make);
}
