import { Context, Effect, Layer } from "effect";
import type { DocumentSource, StoredDocument } from "../contract/documents.ts";
import type {
  Preview as PreviewResult,
  PreviewInput,
  PreviewSection,
} from "../contract/preview.ts";
import { splitHeadings } from "../core/headings.ts";
import { whyUnread } from "../core/rules.ts";
import { describePlugin, readAgentFile, type InstalledPlugin } from "./agent-text.ts";
import { Documents } from "./documents.ts";
import { attempt, messageOf } from "./plugin-api.ts";
import { Prompts } from "./prompts.ts";
import { SourceStore } from "./source/store.ts";

/** A line that only imports AGENTS.md, which Claude Code replaces with that file. */
export const IMPORTS_AGENTS = /^\s*@(?:\.\/)?AGENTS\.md\s*$/m;

const joined = (items: readonly { text: string }[]) => items.map(({ text }) => text).join("\n\n");

const fileItems = (id: string, markdown: string, subPath: string) =>
  splitHeadings(markdown).map(({ name, text }, index) => ({
    id: `${id}#${index}`,
    name,
    text,
    subPath,
    when: null,
  }));

function toolNotes(installed: readonly InstalledPlugin[]): PreviewSection {
  const items = installed
    .filter((plugin) => plugin.status === "running")
    .flatMap((plugin) => {
      const described = describePlugin(plugin);
      return (described?.files ?? [])
        .filter(({ kind }) => kind === "tool-instructions")
        .map((file) => ({
          id: `${plugin.id}/${file.path}`,
          name: file.tool ?? file.path,
          text: readAgentFile(plugin, file.path).content.trim(),
          subPath: `plugins/${plugin.id}/file/${file.path}`,
          when: null,
        }));
    })
    .filter(({ text }) => text !== "");
  return {
    id: "tools",
    title: "Tool notes",
    raw: joined(items),
    items,
    note: "bb's built-in plugins add notes of their own that can't be shown here.",
  };
}

function fileSection(
  source: DocumentSource,
  [path, content]: readonly [string, string],
): PreviewSection {
  const items = fileItems(path, content, `projects/${source.projectId}/${source.sourceId}/${path}`);
  return { id: path, title: path, raw: content.trim(), items, note: null };
}

/** Shows a part that could not be read in its own place, so the rest still shows. */
const orNote =
  (id: string, title: string) =>
  <E, R>(sections: Effect.Effect<PreviewSection[], E, R>) =>
    sections.pipe(
      Effect.catch((error) =>
        Effect.succeed([{ id, title, raw: "", items: [], note: messageOf(error) }]),
      ),
    );

const make = Effect.gen(function* () {
  const store = yield* SourceStore;
  const { source } = store;
  const { readDocument } = yield* Documents;
  const prompts = yield* Prompts;

  /** The files this agent reads in the checkout: bb adds `.bb/AGENTS.md`, the agent the rest. */
  const projectFiles = Effect.fnUntraced(function* (provider: string, checkout: DocumentSource) {
    const open = (path: string) => readDocument({ ...checkout, path });
    const [bbFile, agents, claude] = yield* Effect.all(
      [
        open(".bb/AGENTS.md"),
        open("AGENTS.md"),
        provider === "claude-code" ? open("CLAUDE.md") : Effect.succeed(null),
      ],
      { concurrency: "unbounded" },
    );
    const files: [string, StoredDocument][] = [[".bb/AGENTS.md", bbFile]];
    // Claude Code reads CLAUDE.md, and AGENTS.md only when there is no CLAUDE.md or it imports it.
    if (claude === null || claude.sha256 === null) files.push(["AGENTS.md", agents]);
    else {
      if (IMPORTS_AGENTS.test(claude.content)) files.push(["AGENTS.md", agents]);
      files.push([
        "CLAUDE.md",
        { ...claude, content: claude.content.replace(IMPORTS_AGENTS, "").trim() },
      ]);
    }
    return files
      .filter(([, file]) => file.sha256 !== null && file.content.trim() !== "")
      .map(([path, file]) => fileSection(checkout, [path, file.content]));
  });

  return {
    preview: Effect.fnUntraced(function* ({
      provider,
      hostId,
      model,
      source: checkout,
    }: PreviewInput) {
      yield* store.refresh;
      const session = {
        host: { id: hostId },
        provider: { id: provider, model },
        project: { id: checkout?.projectId ?? "" },
      };
      const reasons = source
        .rulesState()
        .rules.map((rule) => ({ rule, why: whyUnread(rule, session) }));
      const rules = reasons
        .filter(({ why }) => why === null)
        .map(({ rule }) => ({
          id: rule.id,
          name: rule.name || "Untitled rule",
          text: rule.instructions.trim(),
          subPath: `rules/${rule.id}`,
          when: rule.when,
        }));
      const docs = source.docs();
      const [tools, project] = yield* Effect.all(
        [
          prompts.installed.pipe(
            Effect.flatMap((installed) => attempt(async () => [toolNotes(installed)])),
            orNote("tools", "Tool notes"),
          ),
          checkout === null
            ? Effect.succeed([])
            : projectFiles(provider, checkout).pipe(orNote("project", "Project files")),
        ],
        { concurrency: "unbounded" },
      );
      const global = docs
        .filter((doc) => doc.enabled && doc.body.trim() !== "")
        .map((doc) => ({
          id: doc.id,
          title: docs.length === 1 ? "Global AGENTS.md" : doc.name,
          raw: doc.body.trim(),
          items: fileItems(doc.id, doc.body, `docs/${doc.id}`),
          note: null,
        }));
      return {
        sections: [
          ...tools,
          { id: "rules", title: "Rules", raw: joined(rules), items: rules, note: null },
          ...global,
          ...project,
        ].filter(({ items, note }) => items.length > 0 || note !== null),
        notRead: [
          ...reasons.flatMap(({ rule, why }) =>
            why === null
              ? []
              : [
                  {
                    id: rule.id,
                    name: rule.name || "Untitled rule",
                    subPath: `rules/${rule.id}`,
                    why,
                    when: rule.when,
                  },
                ],
          ),
          ...docs
            .filter((doc) => !doc.enabled)
            .map((doc) => ({
              id: doc.id,
              name: doc.name,
              subPath: `docs/${doc.id}`,
              why: "off" as const,
              when: null,
            })),
        ],
      } satisfies PreviewResult;
    }),
  };
});

/** Everything an agent on a machine, model and checkout would read, in order. */
export class Preview extends Context.Service<Preview, Effect.Success<typeof make>>()(
  "agent-instructions/server/Preview",
) {
  static readonly layer = Layer.effect(Preview, make);
}
