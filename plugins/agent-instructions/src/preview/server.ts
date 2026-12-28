import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { DocumentFile, StoredDocument } from "../documents/model.ts";
import { describePlugin, readAgentFile } from "../prompts/server/lib/agent-text.ts";
import { installedPlugins } from "../prompts/server/lib/installed.ts";
import { whyUnread } from "../shared/rules.ts";
import type { SourceStore } from "../source/store.ts";
import { splitHeadings, type Preview, type PreviewInput, type PreviewSection } from "./preview.ts";

type Read = (file: DocumentFile) => Promise<StoredDocument>;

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

export function previewHandlers(bb: BbPluginApi, store: SourceStore, read: Read) {
  async function toolNotes(): Promise<PreviewSection> {
    const items = (await installedPlugins(bb))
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

  /** The files this agent reads in the checkout: bb adds `.bb/AGENTS.md`, the agent the rest. */
  async function projectFiles(
    provider: string,
    source: NonNullable<PreviewInput["source"]>,
  ): Promise<PreviewSection[]> {
    const open = (path: string) => read({ ...source, path });
    const section = (path: string, content: string): PreviewSection => {
      const items = fileItems(
        path,
        content,
        `projects/${source.projectId}/${source.sourceId}/${path}`,
      );
      return { id: path, title: path, raw: content.trim(), items, note: null };
    };
    const [bbFile, agents, claude] = await Promise.all([
      open(".bb/AGENTS.md"),
      open("AGENTS.md"),
      provider === "claude-code" ? open("CLAUDE.md") : null,
    ]);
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
      .map(([path, file]) => section(path, file.content));
  }

  return {
    async preview({ provider, hostId, model, source }: PreviewInput): Promise<Preview> {
      await store.reloadFromDisk("disk");
      const session = {
        host: { id: hostId },
        provider: { id: provider, model },
        project: { id: source?.projectId ?? "" },
      };
      const reasons = store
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
      const docs = store.docs();
      const failed = (id: string, title: string) => (error: unknown) => [
        {
          id,
          title,
          raw: "",
          items: [],
          note: error instanceof Error ? error.message : String(error),
        },
      ];
      const [tools, project] = await Promise.all([
        toolNotes().then((section) => [section], failed("tools", "Tool notes")),
        source === null
          ? []
          : projectFiles(provider, source).catch(failed("project", "Project files")),
      ]);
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
      };
    },
  };
}
