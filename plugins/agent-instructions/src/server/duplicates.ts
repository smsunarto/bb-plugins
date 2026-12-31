import { experimental_PluginRpcRefusal as Refusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { posix } from "node:path";
import type { CatalogChange } from "../contract/catalog.ts";
import type { documentHandlers } from "./documents.ts";
import type { DocumentSource } from "../contract/documents.ts";
import type { SourceStore } from "./source/store.ts";
import type { DuplicateLine, DuplicateSkill, LineHome } from "../contract/duplicates.ts";
import {
  comparable,
  comparableLines,
  differingLines,
  withoutLine,
} from "../core/duplicate-lines.ts";

type Text = { home: LineHome; name: string; text: string };
type Outcome = { outcome: "removed" | "missing" | "conflict" };

const PROJECT_FILES = ["AGENTS.md", "CLAUDE.md", ".bb/AGENTS.md"];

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

export function duplicateHandlers(
  bb: BbPluginApi,
  store: SourceStore,
  documents: ReturnType<typeof documentHandlers>,
  /** Saves through the catalog's own path, so the change is also published. */
  change: (change: CatalogChange) => Promise<{ outcome: string }>,
) {
  function globalTexts(): Text[] {
    const docs = store.docs();
    return [
      ...docs
        .filter((doc) => doc.enabled)
        .map((doc): Text => ({
          home: { kind: "doc", id: doc.id },
          name: docs.length === 1 ? "Global AGENTS.md" : doc.name,
          text: doc.body,
        })),
      ...store
        .rulesState()
        .rules.filter((rule) => rule.enabled)
        .map((rule): Text => ({
          home: { kind: "rule", id: rule.id },
          name: rule.name || "Untitled rule",
          text: rule.instructions,
        })),
    ];
  }

  /** The checkout's own skill folders whose name is one of yours. */
  async function skillCopies(source: DocumentSource): Promise<DuplicateSkill[]> {
    const mine = new Map(
      store
        .skills()
        .filter((skill) => skill.enabled)
        .map((skill) => [skill.name, skill]),
    );
    const { files } = await documents.documentFiles(source);
    const directories = files
      .filter((path) => path.endsWith("/SKILL.md"))
      .map((path) => posix.dirname(path))
      .filter((directory) => mine.has(posix.basename(directory)));
    const found = await Promise.all(
      directories.map(async (directory): Promise<DuplicateSkill | null> => {
        const name = posix.basename(directory);
        const [theirs, ours] = await Promise.all([
          documents.readDocument({ ...source, path: `${directory}/SKILL.md` }),
          store.readFileFresh({ skill: name, path: "SKILL.md" }),
        ]);
        // A linked folder is another path to one copy, not a second copy.
        if (ours === null || theirs.sha256 === null || theirs.readOnly !== null) return null;
        return {
          name,
          directory,
          source,
          differing: differingLines(new TextDecoder().decode(ours.bytes), theirs.content),
          files: files.filter((path) => path.startsWith(`${directory}/`)).length,
        };
      }),
    );
    return found.filter((skill) => skill !== null);
  }

  async function removeFrom(home: LineHome, text: string): Promise<Outcome> {
    if (home.kind === "file") {
      const file = { ...home.source, path: home.path };
      const read = await documents.readDocument(file);
      if (read.readOnly !== null) throw new Refusal({ code: "conflict", message: read.readOnly });
      const content = withoutLine(read.content, text);
      if (content === null) return { outcome: "missing" };
      const saved = await documents.saveDocument({ ...file, content, expectedSha256: read.sha256 });
      return { outcome: saved.outcome === "written" ? "removed" : "conflict" };
    }
    if (home.kind === "doc") {
      const doc = store.docs().find(({ id }) => id === home.id);
      const file = await store.readFileFresh({ doc: home.id });
      if (!doc || file === null) return { outcome: "missing" };
      const body = withoutLine(doc.body, text);
      if (body === null) return { outcome: "missing" };
      const saved = await change({
        op: "saveDoc",
        id: home.id,
        body,
        expectedSha256: file.sha256,
      });
      return { outcome: saved.outcome === "saved" ? "removed" : "conflict" };
    }
    const rule = store.rulesState().rules.find(({ id }) => id === home.id);
    const instructions = rule === undefined ? null : withoutLine(rule.instructions, text);
    if (rule === undefined || instructions === null) return { outcome: "missing" };
    // A rule that said nothing else goes to Recently deleted instead of staying empty.
    const { outcome } = await store.changeRule(
      instructions.trim() === ""
        ? { op: "delete", previous: rule }
        : { op: "save", previous: rule, rule: { ...rule, instructions } },
    );
    return { outcome: outcome === "saved" ? "removed" : "conflict" };
  }

  return {
    async duplicateLines() {
      await store.reloadFromDisk("disk");
      return { lines: repeats(globalTexts()) };
    },

    async projectDuplicates(source: DocumentSource) {
      const [skills, ...read] = await Promise.all([
        skillCopies(source),
        ...PROJECT_FILES.map(async (path) => ({
          path,
          file: await documents.readDocument({ ...source, path }),
        })),
      ]);
      const texts = read
        .filter(({ file }) => file.sha256 !== null && file.readOnly === null)
        .map(({ path, file }): Text => ({
          home: { kind: "file", source, path },
          name: path,
          text: file.content,
        }));
      return { lines: repeats([...globalTexts(), ...texts], texts), skills };
    },

    async removeLine({ text, from }: { text: string; from: LineHome }): Promise<Outcome> {
      if (comparable(text) === null) return { outcome: "missing" };
      await store.reloadFromDisk("disk");
      return removeFrom(from, text);
    },

    async removeProjectSkill({ source, directory }: { source: DocumentSource; directory: string }) {
      const skill = `${directory}/SKILL.md`;
      const name = posix.basename(directory);
      const theirs = await documents.readDocument({ ...source, path: skill });
      if (theirs.sha256 === null) return null;
      if (theirs.readOnly !== null)
        throw new Refusal({ code: "conflict", message: theirs.readOnly });
      // Only a copy goes this way: without your own, the project would lose the skill.
      if (store.findSkill(name) === null)
        throw new Refusal({
          code: "conflict",
          message: `You have no ${name} skill to keep instead.`,
        });
      await bb.sdk.files.remove({
        hostId: source.hostId,
        path: posix.join(source.rootPath, directory),
        rootPath: posix.join(source.rootPath, posix.dirname(directory)),
        recursive: true,
      });
      return null;
    },
  };
}
