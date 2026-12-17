import { MarkdownEditor } from "@bb-plugins/markdown-editor/deferred";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  AgentFile,
  FileContent,
  FileKind,
  Plugin,
  SaveResult,
  Tool,
} from "../shared/schema.ts";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Item, ItemActions, ItemContent, ItemTitle } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Textarea } from "@bb-plugins/ui/textarea";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import { Hint, UnsavedDot } from "../../app/hint.tsx";
import { TOUCH_TARGET } from "../../app/keys.ts";
import { queryClient } from "./query.ts";
import { queryKey, useRpcMutation, useRpcQuery } from "./rpc.ts";
import "./prompt-editor.css";

const PANEL_PATH = "instructions";

/** What the editor shows: a file, or a tool whose text lives in code. */
type Selection = { pluginId: string; path: string } | { pluginId: string; tool: string };

/**
 * The URL is the selection, so the page and its sidebar Plugins list agree:
 * `<pluginId>/file/<path>` or `<pluginId>/tool/<name>`. bb encodes and decodes
 * each segment, so these stay raw.
 */
function selectionSubPath(selection: Selection): string {
  return "path" in selection
    ? `${selection.pluginId}/file/${selection.path}`
    : `${selection.pluginId}/tool/${selection.tool}`;
}

export function parsePromptSelection(subPath: string): Selection | null {
  const [pluginId, kind, ...rest] = subPath.split("/");
  if (!pluginId || rest.length === 0) return null;
  if (kind === "file") return { pluginId, path: rest.join("/") };
  if (kind === "tool" && rest.length === 1) return { pluginId, tool: rest[0]! };
  return null;
}

function useSelect(): (selection: Selection) => void {
  const navigate = useBbNavigate();
  return (selection) =>
    navigate.toPluginPanel(PANEL_PATH, { subPath: `prompts/${selectionSubPath(selection)}` });
}

const KIND_LABEL: Record<FileKind, string> = {
  "tool-description": "Tool description",
  "tool-instructions": "Tool thread snippet",
  prompt: "Prompt",
  skill: "Skill",
  reference: "Reference file",
};

const draftKey = (pluginId: string, path: string) => `${pluginId}\u0000${path}`;

/**
 * Unsaved text and the file content it was typed over. Saving sends `base`
 * as the expected disk content, so a refetch never hides a conflict.
 */
type Draft = { base: string; text: string };
type DraftUpdate = (draft: Draft | undefined) => Draft | undefined;

/**
 * Unsaved edits, keyed by `draftKey`. The page edits them and the sidebar Plugins list
 * marks them, so they live outside both components, for the app session.
 */
let drafts: ReadonlyMap<string, Draft> = new Map();
// Sidebar subscribers only need to know which files have edits.
let dirtyKeys: ReadonlySet<string> = new Set();
const draftListeners = new Set<() => void>();

/** Start an isolated preview without unsaved edits from a previous fixture. */
export function clearDraftsForTest(): void {
  drafts = new Map();
  dirtyKeys = new Set();
  for (const listener of draftListeners) listener();
}

function subscribeDrafts(listener: () => void) {
  draftListeners.add(listener);
  return () => void draftListeners.delete(listener);
}

function useDrafts(): ReadonlyMap<string, Draft> {
  return useSyncExternalStore(subscribeDrafts, () => drafts);
}

function updateDraft(key: string, update: DraftUpdate) {
  const current = drafts.get(key);
  const draft = update(current);
  if (draft === current) return;
  const next = new Map(drafts);
  if (draft === undefined) next.delete(key);
  else next.set(key, draft);
  if (next.size !== drafts.size) dirtyKeys = new Set(next.keys());
  drafts = next;
  for (const listener of draftListeners) listener();
}

function PluginList(props: {
  plugins: Plugin[];
  selection: Selection | null;
  dirty: ReadonlySet<string>;
  onSelect: (selection: Selection) => void;
  compactHome?: boolean;
}) {
  return (
    <nav className="pe-list" aria-label="Plugins">
      {props.plugins.map((plugin) => (
        <PluginGroup key={plugin.id} plugin={plugin} {...props} />
      ))}
    </nav>
  );
}

function SkillGroup({
  path,
  selectedPath,
  dirty,
  children,
}: {
  path: string;
  selectedPath: string | null;
  dirty: boolean;
  children: ReactNode;
}) {
  const disclosure = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    // Reveal a newly selected file without overriding manual collapse on refetch.
    if (selectedPath && disclosure.current) disclosure.current.open = true;
  }, [selectedPath]);
  const label = path.replace(/^skills\//, "");
  return (
    <details ref={disclosure} className="pe-skill" aria-label={label}>
      <summary className="pe-skill-summary">
        {label.replace(/\/?SKILL\.md$/, "") || "Skills"}
        {dirty && <UnsavedDot className="ml-1" />}
      </summary>
      {children}
    </details>
  );
}

/** A plugin's files by role; each reference belongs to its nearest SKILL.md, if any. */
function groupFiles(plugin: Plugin) {
  const snippets = new Map(
    plugin.files.filter((f) => f.kind === "tool-instructions").map((f) => [f.tool, f]),
  );
  const prompts = plugin.files.filter((f) => f.kind === "prompt");
  const skills = plugin.files.filter((f) => f.kind === "skill");
  const skillGroups = skills.map((skill) => ({
    skill,
    directory: skill.path.slice(0, -"SKILL.md".length),
    references: new Array<AgentFile>(),
  }));
  const references: AgentFile[] = [];
  for (const file of plugin.files.filter((f) => f.kind === "reference")) {
    // The nearest SKILL.md owns a reference, including nested skills.
    const owner = skillGroups.reduce<(typeof skillGroups)[number] | undefined>(
      (nearest, group) =>
        file.path.startsWith(group.directory) &&
        (!nearest || group.directory.length > nearest.directory.length)
          ? group
          : nearest,
      undefined,
    );
    (owner?.references ?? references).push(file);
  }
  return { snippets, prompts, skillGroups, references };
}

function PluginGroup(props: {
  plugin: Plugin;
  selection: Selection | null;
  dirty: ReadonlySet<string>;
  onSelect: (selection: Selection) => void;
  compactHome?: boolean;
}) {
  const { plugin, selection, dirty, onSelect, compactHome } = props;
  const selected = selection?.pluginId === plugin.id;
  // The header collapses the selected plugin's files; the next selection opens them again.
  const selectionKey = selection === null ? "" : selectionSubPath(selection);
  const [collapsedAt, setCollapsedAt] = useState<string | null>(null);
  const [compactExpanded, setCompactExpanded] = useState(false);
  const open = compactHome ? compactExpanded : selected && collapsedAt !== selectionKey;
  const groups = useMemo(() => (open ? groupFiles(plugin) : null), [open, plugin]);
  const isSelected = (entry: Selection) =>
    selection !== null &&
    selection.pluginId === entry.pluginId &&
    ("path" in selection && "path" in entry
      ? selection.path === entry.path
      : "tool" in selection && "tool" in entry && selection.tool === entry.tool);
  const first: Selection | null = plugin.tools[0]
    ? toolSelection(plugin.id, plugin.tools[0])
    : plugin.files[0]
      ? { pluginId: plugin.id, path: plugin.files[0].path }
      : null;

  const fileRow = (file: AgentFile, label: string, name?: string) => {
    const entry = { pluginId: plugin.id, path: file.path };
    return (
      <Item key={file.path} asChild size="row" className="relative">
        <button
          type="button"
          aria-label={name}
          aria-current={isSelected(entry) || undefined}
          onClick={() => onSelect(entry)}
        >
          <ItemContent>
            <ItemTitle>{label}</ItemTitle>
          </ItemContent>
          {dirty.has(draftKey(plugin.id, file.path)) && (
            <ItemActions>
              <UnsavedDot />
            </ItemActions>
          )}
        </button>
      </Item>
    );
  };

  return (
    <section className="pe-group">
      <Item asChild size="row" className="relative">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            if (compactHome) setCompactExpanded((current) => !current);
            else if (open) setCollapsedAt(selectionKey);
            else if (selected) setCollapsedAt(null);
            else if (first) onSelect(first);
          }}
        >
          <ItemTitle className="min-w-0 flex-1">{plugin.name}</ItemTitle>
          <ItemActions>
            <span className="pe-meta">
              {plugin.readOnly !== null ? "read-only" : countLabel(plugin)}
            </span>
          </ItemActions>
        </button>
      </Item>
      {groups && (
        <div className="pe-files">
          {plugin.tools.length > 0 && <h3 className="pe-label">Tools</h3>}
          {plugin.tools.map((tool) => {
            const entry = toolSelection(plugin.id, tool);
            const snippet = groups.snippets.get(tool.name);
            return (
              <div key={tool.name}>
                <Item asChild size="row" className="relative">
                  <button
                    type="button"
                    aria-current={isSelected(entry) || undefined}
                    onClick={() => onSelect(entry)}
                  >
                    <ItemContent>
                      <ItemTitle className="font-mono">{tool.name}</ItemTitle>
                    </ItemContent>
                    {(tool.file === null ||
                      tool.drift ||
                      (tool.file !== null && dirty.has(draftKey(plugin.id, tool.file)))) && (
                      <ItemActions className="gap-1">
                        {tool.file === null && (
                          <Badge variant="outline" className="py-0">
                            code
                          </Badge>
                        )}
                        {tool.drift && (
                          <Badge variant="warning" className="py-0">
                            stale
                          </Badge>
                        )}
                        {tool.file !== null && dirty.has(draftKey(plugin.id, tool.file)) && (
                          <UnsavedDot />
                        )}
                      </ItemActions>
                    )}
                  </button>
                </Item>
                {snippet && (
                  <div className="ps-3">
                    {fileRow(snippet, "thread snippet", `${tool.name} thread snippet`)}
                  </div>
                )}
              </div>
            );
          })}
          {groups.prompts.length > 0 && <h3 className="pe-label">Prompts</h3>}
          {groups.prompts.map((file) => fileRow(file, file.path.replace(/^instructions\//, "")))}
          {groups.skillGroups.length > 0 && <h3 className="pe-label">Skills</h3>}
          {groups.skillGroups.map(({ skill, directory, references }) => (
            <SkillGroup
              key={skill.path}
              path={skill.path}
              selectedPath={
                selection?.pluginId === plugin.id &&
                "path" in selection &&
                [skill, ...references].some((file) => file.path === selection.path)
                  ? selection.path
                  : null
              }
              dirty={[skill, ...references].some((file) =>
                dirty.has(draftKey(plugin.id, file.path)),
              )}
            >
              <div className="ps-3">
                {fileRow(skill, "SKILL.md")}
                {references.map((file) => fileRow(file, file.path.slice(directory.length)))}
              </div>
            </SkillGroup>
          ))}
          {groups.references.length > 0 && <h3 className="pe-label">Reference files</h3>}
          {groups.references.map((file) => fileRow(file, file.path.replace(/^skills\//, "")))}
        </div>
      )}
    </section>
  );
}

function toolSelection(pluginId: string, tool: Tool): Selection {
  return tool.file === null ? { pluginId, tool: tool.name } : { pluginId, path: tool.file };
}

function countLabel(plugin: Plugin): string {
  const parts = [
    plugin.tools.length > 0 && `${plugin.tools.length} tool${plugin.tools.length === 1 ? "" : "s"}`,
    plugin.files.length > 0 && `${plugin.files.length} file${plugin.files.length === 1 ? "" : "s"}`,
  ];
  return parts.filter(Boolean).join(" · ");
}

/** A tool whose description is a string in the plugin's code. */
function CodeTool(props: { plugin: Plugin; tool: Tool }) {
  return (
    <div className="pe-editor">
      <header className="pe-editor-head">
        <div>
          <p className="pe-label">Tool description · {props.plugin.name}</p>
          <h2 className="pe-mono" title={props.tool.name}>
            {props.tool.name}
          </h2>
        </div>
      </header>
      <Alert role="none">
        <AlertDescription>
          This description is defined in the plugin's code, so it is shown read-only. Move it to{" "}
          <code>instructions/tools/{props.tool.name}.md</code> to edit it here.
        </AlertDescription>
      </Alert>
      <pre className="pe-readonly">{props.tool.live ?? "bb reports no description."}</pre>
    </div>
  );
}

function Notices(props: {
  plugin: Plugin;
  stale: boolean;
  changed: boolean;
  error: string | null;
  result: SaveResult | null;
  /** The file's path when it changed on disk under a draft. */
  moved: string | null;
}) {
  const { plugin, stale, changed, error, result, moved } = props;
  return (
    <>
      {plugin.readOnly !== null && (
        <Alert role="none">
          <AlertDescription>{plugin.readOnly}</AlertDescription>
        </Alert>
      )}
      {stale && (
        <Alert variant="warning" role="none">
          <AlertDescription>
            The agent still sees the previous description. Reload {plugin.name} to apply this file.
          </AlertDescription>
        </Alert>
      )}
      {moved !== null && (
        <output>
          <Alert variant="warning" role="none">
            <AlertDescription>
              {moved} changed on disk after you started editing. Revert to load the new text, or
              copy your edit first.
            </AlertDescription>
          </Alert>
        </output>
      )}
      {error !== null && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {result !== null && result.reloadError !== null && (
        <Alert variant="warning" role="alert">
          <AlertDescription>
            Saved, but {plugin.name} did not reload: {result.reloadError}
          </AlertDescription>
        </Alert>
      )}
      {result !== null && result.reloadError === null && !changed && (
        <output>
          <Alert variant="success" role="none">
            <AlertDescription>Saved. {plugin.name} reloaded with the new text.</AlertDescription>
          </Alert>
        </output>
      )}
    </>
  );
}

/** Reserves the editor's head and text area while its data loads. */
function EditorSkeleton({ label }: { label: string }) {
  return (
    <div className="pe-editor" aria-busy="true">
      <span className="sr-only">{label}…</span>
      <Skeleton className="h-3 w-[30%]" />
      <Skeleton className="h-5 w-1/2" />
      <Skeleton className="min-h-60 flex-1" />
    </div>
  );
}

function FileMetadata(props: { chars: number; over: boolean; loaded: FileContent }) {
  const { chars, over, loaded } = props;
  return (
    <div className="pe-editor-foot md:order-last">
      <span className="pe-meta tabular-nums" data-tone={over ? "bad" : undefined}>
        {chars.toLocaleString()}
        {loaded.maxChars !== null && ` / ${loaded.maxChars.toLocaleString()}`} chars
      </span>
      {loaded.placeholders.length > 0 && (
        <Hint label="The plugin's code fills these. Keep each one.">
          <span className="pe-chips">
            {loaded.placeholders.map((key) => (
              <Badge key={key} variant="secondary" className="font-mono">{`{{${key}}}`}</Badge>
            ))}
          </span>
        </Hint>
      )}
    </div>
  );
}

function FileEditorField(props: {
  path: string;
  value: string;
  readOnly: boolean;
  onChange: (text: string) => void;
  onSave: () => void;
}) {
  const { path, value, readOnly, onChange, onSave } = props;
  const handleKeyDown = (event: {
    metaKey: boolean;
    ctrlKey: boolean;
    key: string;
    preventDefault: () => void;
  }) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "s") {
      event.preventDefault();
      onSave();
    }
  };
  if (/\.(md|markdown)$/i.test(path)) {
    return (
      <MarkdownEditor
        className="pe-textarea"
        aria-label={path}
        readOnly={readOnly}
        value={value}
        onChange={onChange}
        onKeyDown={handleKeyDown}
      />
    );
  }
  return (
    <Textarea
      className="pe-textarea"
      aria-label={path}
      spellCheck={false}
      readOnly={readOnly}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={handleKeyDown}
    />
  );
}

function FileEditor(props: {
  plugin: Plugin;
  file: AgentFile;
  draft: Draft | undefined;
  onDraft: (update: DraftUpdate) => void;
}) {
  const { plugin, file, draft, onDraft } = props;
  const ref = { pluginId: plugin.id, path: file.path };
  const loaded = useRpcQuery("file", ref);
  const queryClient = useQueryClient();
  const save = useRpcMutation("save", {
    onSuccess: async (result, input) => {
      // Keep anything typed while the plugin reloaded, now based on the saved file.
      onDraft((current) =>
        current === undefined || current.text === input.content
          ? undefined
          : { base: result.content, text: current.text },
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKey("file", ref) }),
        queryClient.invalidateQueries({ queryKey: queryKey("plugins") }),
      ]);
    },
  });
  const tool = plugin.tools.find((t) => t.file === file.path);
  const readOnly = plugin.readOnly;

  if (loaded.isPending) return <EditorSkeleton label={`Loading ${file.path}`} />;
  if (loaded.isError) {
    return (
      <div className="pe-editor">
        <Alert variant="destructive" role="alert">
          <AlertDescription>{loaded.error.message}</AlertDescription>
        </Alert>
      </div>
    );
  }
  const original = draft?.base ?? loaded.data.content;
  const value = draft?.text ?? original;
  const changed = file.kind === "reference" ? value !== original : value.trim() !== original.trim();
  const moved = draft !== undefined && draft.base !== loaded.data.content;
  const chars = value.trim().length;
  const over = loaded.data.maxChars !== null && chars > loaded.data.maxChars;
  const submit = () => {
    if (!changed || readOnly !== null || save.isPending) return;
    save.mutate({ ...ref, previous: original, content: value });
  };
  const updateText = (text: string) => {
    onDraft((current) => {
      const base = current?.base ?? loaded.data.content;
      return text === base ? undefined : { base, text };
    });
  };

  return (
    <div className="pe-editor">
      <header className="pe-editor-head">
        <div>
          <p className="pe-label">
            {KIND_LABEL[file.kind]} · {plugin.name}
          </p>
          <h2 className="pe-mono" title={file.path}>
            {file.path}
          </h2>
        </div>
        {readOnly === null && (
          <div className="pe-actions">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={TOUCH_TARGET}
              disabled={!changed || save.isPending}
              onClick={() => onDraft(() => undefined)}
            >
              Revert
            </Button>
            <Button
              type="button"
              size="sm"
              className={`${TOUCH_TARGET} min-w-28`}
              disabled={!changed || over || save.isPending}
              onClick={submit}
            >
              {save.isPending ? "Saving…" : "Save & reload"}
            </Button>
          </div>
        )}
      </header>
      <Notices
        plugin={plugin}
        stale={tool?.drift === true && !changed}
        changed={changed}
        error={save.isError ? save.error.message : null}
        result={save.data ?? null}
        moved={moved ? file.path : null}
      />
      {/* The phone editor grows with the document as rich text loads. Keep its
          character count and placeholder names beside the header on phones. */}
      <FileMetadata chars={chars} over={over} loaded={loaded.data} />
      <FileEditorField
        path={file.path}
        value={value}
        readOnly={readOnly !== null}
        onChange={updateText}
        onSave={submit}
      />
    </div>
  );
}

/** The Plugins list in the page's left sidebar: every plugin's tools, prompts, and skills. */
function PluginsTabBody({ subPath, compactHome }: { subPath: string; compactHome?: boolean }) {
  const plugins = useRpcQuery("plugins", null);
  const dirty = useSyncExternalStore(subscribeDrafts, () => dirtyKeys);
  const select = useSelect();
  if (plugins.isPending)
    return (
      <div className="pe-panel pe-sidebar pe-list" aria-busy="true">
        <span className="sr-only">Loading plugins…</span>
        {Array.from({ length: 8 }, (_, index) => (
          <Skeleton key={index} className="mx-2 my-3 h-4" />
        ))}
      </div>
    );
  if (plugins.isError) {
    return (
      <div className="pe-panel pe-sidebar pe-tab-state">
        <Alert variant="destructive" role="alert">
          <AlertDescription>{plugins.error.message}</AlertDescription>
        </Alert>
      </div>
    );
  }
  return (
    <div className="pe-panel pe-sidebar">
      <PluginList
        plugins={plugins.data.plugins}
        selection={parsePromptSelection(subPath)}
        dirty={dirty}
        onSelect={select}
        compactHome={compactHome}
      />
    </div>
  );
}

function PromptEditor({ subPath }: { subPath: string }) {
  const plugins = useRpcQuery("plugins", null);
  const drafts = useDrafts();

  if (plugins.isPending)
    return (
      <div className="pe-panel">
        <EditorSkeleton label="Loading plugins" />
      </div>
    );
  if (plugins.isError) {
    return (
      <div className="pe-panel">
        <Alert variant="destructive" role="alert">
          <AlertDescription>{plugins.error.message}</AlertDescription>
        </Alert>
      </div>
    );
  }

  const selection = parsePromptSelection(subPath);
  const plugin = plugins.data.plugins.find((p) => p.id === selection?.pluginId);

  let body = (
    <div className="pe-editor pe-empty">
      <EmptyState message="Pick a tool, prompt, or skill in the sidebar." />
    </div>
  );
  if (plugin && selection && "tool" in selection) {
    const tool = plugin.tools.find((t) => t.name === selection.tool);
    if (tool) body = <CodeTool plugin={plugin} tool={tool} />;
  } else if (plugin && selection && "path" in selection) {
    const file = plugin.files.find((f) => f.path === selection.path);
    const key = draftKey(plugin.id, selection.path);
    if (file) {
      body = (
        <FileEditor
          key={key}
          plugin={plugin}
          file={file}
          draft={drafts.get(key)}
          onDraft={(update) => updateDraft(key, update)}
        />
      );
    }
  }

  return <div className="pe-panel">{body}</div>;
}

export function PromptEditorPage({ subPath }: PluginNavPanelProps) {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <PromptEditor subPath={subPath} />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export function PluginsTab({
  subPath,
  compactHome,
}: PluginNavPanelProps & { compactHome?: boolean }) {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <PluginsTabBody subPath={subPath} compactHome={compactHome} />
      </TooltipProvider>
    </QueryClientProvider>
  );
}
