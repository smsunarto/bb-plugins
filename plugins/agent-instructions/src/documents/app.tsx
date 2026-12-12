import { MarkdownEditor } from "@bb-plugins/markdown-editor/deferred";
import {
  experimental_Icon as Icon,
  useBbNavigate,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useMemo, useState, useSyncExternalStore } from "react";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Button } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { FieldError } from "@bb-plugins/ui/field";
import { Input } from "@bb-plugins/ui/input";
import { Label } from "@bb-plugins/ui/label";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { TruncateStart } from "@bb-plugins/ui/truncate-start";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { claimEscape, TOUCH_TARGET } from "../app/keys.ts";
import { queryClient } from "../app/query.ts";
import "../prompts/app/prompt-editor.css";
import { queryKey, useRpcMutation, useRpcQuery } from "../app/rpc.ts";
import {
  documentBoundary,
  type DocumentFile,
  type DocumentMetadata,
  type DocumentSource,
  type StoredDocument,
} from "./model.ts";

import { DocumentTree } from "./file-tree.tsx";

type Route = {
  scope: "global" | "project";
  projectId: string;
  sourceId: string;
  path: string;
  rootHint?: string;
};
export function parseDocumentRoute(subPath: string): Route {
  let parts: string[];
  try {
    parts = subPath.split("/").map(decodeURIComponent);
  } catch {
    parts = [];
  }
  return {
    scope: parts[0] === "global" ? "global" : "project",
    projectId: parts[1] ?? "",
    sourceId: parts[2] ?? "",
    path: parts.slice(parts[1] === "at" ? 4 : 3).join("/"),
    ...(parts[1] === "at" ? { rootHint: parts[3] ?? "" } : {}),
  };
}
function routePath(source: DocumentSource, path = "") {
  return `${source.scope === "global" ? "global" : "projects"}/${source.projectId}/${source.sourceId}${path ? `/${path}` : ""}`;
}
function selected(metadata: DocumentMetadata, route: Route): DocumentSource | null {
  const projectId =
    (route.projectId === "at" ? "" : route.projectId) ||
    (route.scope === "global" ? metadata.globalProjectId : null);
  const project = metadata.projects.find(
    (p) =>
      p.id === projectId ||
      (route.projectId === "at" &&
        route.scope === "project" &&
        p.sources.some((s) => s.hostId === route.sourceId && s.rootPath === route.rootHint)),
  );
  const source =
    project?.sources.find((s) =>
      route.projectId === "at"
        ? s.hostId === route.sourceId && s.rootPath === route.rootHint
        : s.id === route.sourceId,
    ) ??
    (!route.sourceId
      ? (project?.sources.find((s) => s.isDefault) ?? project?.sources[0])
      : undefined);
  return project && source
    ? {
        scope: route.scope,
        projectId: project.id,
        sourceId: source.id,
        hostId: source.hostId,
        rootPath: source.rootPath,
      }
    : null;
}

const drafts = new Map<string, { content: string; sha256: string | null }>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
function setDraft(key: string, value: { content: string; sha256: string | null } | undefined) {
  if (value) drafts.set(key, value);
  else drafts.delete(key);
  for (const listener of listeners) listener();
}
export function resetDocumentDraftsForTest() {
  drafts.clear();
  for (const listener of listeners) listener();
}
const identity = (file: DocumentFile) => JSON.stringify(file);

function SourceControls({
  metadata,
  route,
  source,
}: {
  metadata: DocumentMetadata;
  route: Route;
  source: DocumentSource | null;
}) {
  const navigate = useBbNavigate();
  const client = useQueryClient();
  const configure = useRpcMutation("setGlobalProject", {
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: queryKey("documentSources") });
      navigate.toPluginPanel("instructions", { subPath: "global" });
    },
  });
  const project = metadata.projects.find(
    (p) =>
      p.id ===
      (source?.projectId ??
        (route.scope === "global" ? metadata.globalProjectId : route.projectId)),
  );
  const projectLabel = route.scope === "global" ? "Global source project" : "Project";
  const projectId = useId();
  const checkoutId = useId();
  return (
    <div className="@container border-b border-border p-4">
      <div className="grid gap-3 @min-[520px]:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={projectId} className="text-xs font-normal text-muted-foreground">
            {projectLabel}
          </Label>
          <Select
            value={source?.projectId || undefined}
            disabled={configure.isPending}
            onValueChange={(id) => {
              if (route.scope === "global") configure.mutate({ projectId: id });
              else navigate.toPluginPanel("instructions", { subPath: `projects/${id}` });
            }}
          >
            <SelectTrigger id={projectId} className={`w-full min-w-0 ${TOUCH_TARGET}`}>
              <SelectValue placeholder="Choose a project" />
            </SelectTrigger>
            <SelectContent>
              <SelectGroup>
                {metadata.projects.map((p) => (
                  <SelectItem key={p.id} value={p.id}>
                    {p.name}
                  </SelectItem>
                ))}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>
        {project && (
          <div className="flex min-w-0 flex-col gap-1">
            <Label htmlFor={checkoutId} className="text-xs font-normal text-muted-foreground">
              Checkout / machine
            </Label>
            <Select
              value={source?.sourceId || undefined}
              onValueChange={(id) => {
                const next = project.sources.find((s) => s.id === id);
                if (next)
                  navigate.toPluginPanel("instructions", {
                    subPath: routePath({
                      scope: route.scope,
                      projectId: project.id,
                      sourceId: next.id,
                      hostId: next.hostId,
                      rootPath: next.rootPath,
                    }),
                  });
              }}
            >
              <SelectTrigger id={checkoutId} className={`w-full min-w-0 ${TOUCH_TARGET}`}>
                <SelectValue placeholder="Choose a checkout" />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  {project.sources.map((s) => (
                    <SelectItem key={s.id} value={s.id}>
                      {/* The path's end tells two checkouts apart, so it truncates from the start. */}
                      <span className="flex min-w-0 items-center gap-1">
                        <span className="shrink-0">
                          {s.hostName}
                          {s.connected ? "" : " (offline)"} ·
                        </span>
                        <TruncateStart className="min-w-0">{s.rootPath}</TruncateStart>
                      </span>
                    </SelectItem>
                  ))}
                </SelectGroup>
              </SelectContent>
            </Select>
          </div>
        )}
      </div>
      {configure.isError && (
        <FieldError className="mt-2 w-full">{configure.error.message}</FieldError>
      )}
    </div>
  );
}

function DocumentEditor({ file, online }: { file: DocumentFile; online: boolean }) {
  const read = useRpcQuery("readDocument", file, { enabled: online });
  if (read.data)
    return (
      <LoadedDocumentEditor
        file={file}
        online={online}
        stored={read.data}
        reload={() => void read.refetch()}
      />
    );
  if (read.isError)
    return (
      <div className="p-4">
        <Alert variant="destructive" role="alert">
          <AlertDescription>{read.error.message}</AlertDescription>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => void read.refetch()}>
              Retry file
            </Button>
          </div>
        </Alert>
      </div>
    );
  if (!online) return <p className="p-4 text-sm">No cached copy is available on this device.</p>;
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-4" aria-busy="true">
      <span className="sr-only">Loading {file.path}…</span>
      <Skeleton className="h-3 w-24" />
      <Skeleton className="h-5 w-1/2" />
      <Skeleton className="min-h-48 flex-1" />
    </div>
  );
}

function LoadedDocumentEditor({
  file,
  online,
  stored,
  reload,
}: {
  file: DocumentFile;
  online: boolean;
  stored: StoredDocument;
  reload: () => void;
}) {
  const key = identity(file);
  const draft = useSyncExternalStore(subscribe, () => drafts.get(key));
  const client = useQueryClient();
  const save = useRpcMutation("saveDocument", {
    onSuccess: (result, input) => {
      if (result.outcome !== "written") return;
      const current = drafts.get(key);
      client.setQueryData(queryKey("readDocument", file), {
        content: input.content,
        sha256: result.sha256,
        readOnly: null,
      });
      if (current?.content === input.content) setDraft(key, undefined);
      else if (current) setDraft(key, { ...current, sha256: result.sha256 });
      void client.invalidateQueries({ queryKey: ["documentFiles"] });
    },
  });
  const content = draft?.content ?? stored.content;
  const changed = content !== stored.content;
  const disabled = !online || !changed || !!stored.readOnly || save.isPending;
  const submit = () => {
    if (disabled) return;
    save.mutate({ ...file, content, expectedSha256: draft ? draft.sha256 : stored.sha256 });
  };
  const discard = () => {
    setDraft(key, undefined);
    save.reset();
  };
  return (
    <section
      className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4"
      aria-label="File editor"
    >
      <header className="flex shrink-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs text-muted-foreground">
            {file.scope === "global" ? "Global source" : "Project source"}
          </p>
          <h2 className="m-0 min-w-0 truncate font-mono text-sm font-medium" title={file.path}>
            {file.path}
          </h2>
        </div>
        {!stored.readOnly && (
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              className={TOUCH_TARGET}
              disabled={!draft || save.isPending}
              onClick={discard}
            >
              Revert
            </Button>
            <Button size="sm" className={TOUCH_TARGET} disabled={disabled} onClick={submit}>
              {save.isPending ? "Saving…" : "Save"}
            </Button>
          </div>
        )}
      </header>
      {stored.sha256 === null && (
        <p className="text-xs text-muted-foreground">
          This file does not exist yet. Save to create it.
        </p>
      )}
      <SaveNotice
        error={save.error?.message ?? stored.readOnly}
        conflict={save.data?.outcome === "conflict"}
        reload={() => {
          discard();
          reload();
        }}
      />
      <MarkdownEditor
        aria-label={file.path}
        readOnly={!!stored.readOnly}
        value={content}
        // The shared card surface shows where to type, even for an empty new file.
        className="pe-textarea min-h-48 w-full min-w-0"
        aria-keyshortcuts="Control+S Meta+S"
        onSave={submit}
        onChange={(content) =>
          setDraft(key, {
            content,
            sha256: draft ? draft.sha256 : stored.sha256,
          })
        }
      />
      <output className="text-xs text-muted-foreground">
        {changed ? "Unsaved changes" : save.data?.outcome === "written" ? "Saved" : "Source file"}
      </output>
      <GlobalApply file={file} disabled={!online || changed || !!stored.readOnly} />
    </section>
  );
}
function SaveNotice({
  error,
  conflict,
  reload,
}: {
  error: string | null;
  conflict: boolean;
  reload: () => void;
}) {
  if (error)
    return (
      <Alert variant="destructive" role="alert">
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    );
  if (!conflict) return null;
  return (
    <Alert variant="destructive" role="alert">
      <AlertDescription>File changed on disk. Your draft is kept.</AlertDescription>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={reload}>
          Discard draft and reload
        </Button>
      </div>
    </Alert>
  );
}
function GlobalApply({ file, disabled }: { file: DocumentFile; disabled: boolean }) {
  const apply = useRpcMutation("applyDocuments");
  const { path, ...source } = file;
  const task = path.startsWith(".dotfiles/.agents/instructions/")
    ? "render"
    : "install:agent-plugins";
  const needsApply =
    file.scope === "global" &&
    (path.startsWith(".dotfiles/.agents/instructions/") ||
      path.startsWith(".dotfiles/.agents/plugins/"));
  if (!needsApply)
    return (
      <p className="text-xs text-muted-foreground">
        Saved source files are used by new sessions; linked standalone skills may take effect
        immediately.
      </p>
    );
  return (
    <div className="flex flex-col gap-2 text-xs text-muted-foreground">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>Save edits this checkout. Apply updates this machine’s installed copies.</span>
        <Button
          size="sm"
          variant="outline"
          disabled={disabled || apply.isPending}
          onClick={() => apply.mutate({ ...source, task })}
        >
          {apply.isPending
            ? "Applying…"
            : task === "render"
              ? "Apply instructions"
              : "Refresh installed skills"}
        </Button>
      </div>
      {apply.isError && <FieldError>{apply.error.message}</FieldError>}
      {apply.data && (
        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="group h-5 gap-1 px-1 py-0 text-xs text-muted-foreground"
            >
              <Icon
                name="ChevronRight"
                className="size-3.5 transition-transform group-data-[state=open]:rotate-90"
                aria-hidden
              />
              {apply.data.exitCode === 0 ? "Applied" : "Apply failed"}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-xs">
              {apply.data.output}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

/** The sources' load failure with a retry, or a placeholder shaped like the pickers and list. */
function SourcesFallback({
  error,
  list,
  retry,
}: {
  error: Error | null;
  list: boolean;
  retry: () => unknown;
}) {
  if (error)
    return (
      <div className="p-4">
        <Alert variant="destructive" role="alert">
          <AlertDescription>{error.message}</AlertDescription>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => void retry()}>
              Retry
            </Button>
          </div>
        </Alert>
      </div>
    );
  return (
    <div className="flex flex-col gap-3 p-4" aria-busy="true">
      <span className="sr-only">Loading sources…</span>
      {!list && (
        <div className="grid gap-3 border-b border-border pb-4 sm:grid-cols-2">
          <Skeleton className="h-9" />
          <Skeleton className="h-9" />
        </div>
      )}
      {Array.from({ length: list ? 6 : 3 }, (_, index) => (
        <Skeleton key={index} className="h-4" />
      ))}
    </div>
  );
}

/**
 * `list` is the sidebar's file list; `home` is a phone's Projects root, which has no sidebar,
 * so it shows the project pickers and then that list in the page.
 */
function DocumentsBody({
  subPath,
  list = false,
  home = false,
}: PluginNavPanelProps & { list?: boolean; home?: boolean }) {
  const route = parseDocumentRoute(subPath);
  const compact = useIsCompactViewport();
  const metadata = useRpcQuery("documentSources", null);
  if (!metadata.data)
    return <SourcesFallback error={metadata.error} list={list} retry={() => metadata.refetch()} />;
  const source = selected(metadata.data, route);
  const connected =
    source &&
    metadata.data.projects
      .find((p) => p.id === source.projectId)
      ?.sources.find((s) => s.id === source.sourceId)?.connected;
  const file = source && route.path ? { ...source, path: route.path } : null;
  // A phone's open file has a back bar to its project's list, which holds these pickers.
  const pickers = !list && !(compact && file);
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      {pickers && <SourceControls metadata={metadata.data} route={route} source={source} />}
      {pickers && source?.scope === "global" && (
        <p className="px-4 pt-2 text-xs text-muted-foreground">
          Edits stay in this checkout. A receiving fleet sync may replace local changes; publish
          authoring changes before syncing.
        </p>
      )}
      {pickers && (
        <Button
          size="sm"
          variant="ghost"
          className={`self-end ${TOUCH_TARGET}`}
          onClick={() => void metadata.refetch()}
        >
          Refresh sources
        </Button>
      )}
      {source && !connected && (
        <output className="px-4 text-sm text-muted-foreground">
          This machine is offline. Cached files remain available; reconnect to save.
        </output>
      )}
      {!source ? (
        <EmptyState
          className="m-4"
          message="Choose a source project and checkout to edit its instructions and skills."
        />
      ) : list || home ? (
        <DocumentList
          key={JSON.stringify(source)}
          source={source}
          selectedPath={route.path}
          online={!!connected}
        />
      ) : file ? (
        <div className="min-h-0 min-w-0 flex-1">
          <DocumentEditor key={identity(file)} file={file} online={!!connected} />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <EmptyState message="Choose an instruction, skill, or reference file in the sidebar." />
        </div>
      )}
    </div>
  );
}

function DocumentList({
  source,
  selectedPath,
  online,
}: {
  source: DocumentSource;
  selectedPath: string;
  online: boolean;
}) {
  const [query, setQuery] = useState("");
  const [newPath, setNewPath] = useState("");
  const [settledQuery, setSettledQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setSettledQuery(query), 350);
    return () => clearTimeout(timer);
  }, [query]);
  const files = useRpcQuery("documentFiles", source, { enabled: online });
  const extra = useRpcQuery(
    "documentFiles",
    { ...source, query: settledQuery },
    { enabled: online && !!settledQuery && files.data?.truncated === true },
  );
  const paths = useMemo(
    () =>
      [...new Set([...(files.data?.files ?? []), ...(extra.data?.files ?? [])])]
        .filter((path) => path.toLowerCase().includes(query.toLowerCase()))
        .sort(),
    [files.data, extra.data, query],
  );
  const missing = useMemo(() => new Set(files.data?.missing ?? []), [files.data]);
  const incomplete = settledQuery && extra.data ? extra.data.truncated : files.data?.truncated;

  const navigate = useBbNavigate();
  const open = (path: string) =>
    navigate.toPluginPanel("instructions", { subPath: routePath(source, path) });
  return (
    <div className="flex h-full min-h-0 flex-col gap-2 p-3">
      <Input
        type="search"
        aria-label="Find instruction or skill file"
        placeholder="Find a file…"
        className="h-8"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (query) claimEscape(event, () => setQuery(""));
        }}
      />
      {files.isError && (
        <Alert variant="destructive" role="alert">
          <AlertDescription>{files.error.message}</AlertDescription>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" variant="outline" onClick={() => void files.refetch()}>
              Retry files
            </Button>
          </div>
        </Alert>
      )}
      {incomplete && (
        <output className="text-xs text-muted-foreground">
          Some results are omitted. Refine your search to find more files.
        </output>
      )}
      {files.data?.warnings.map((warning) => (
        <Alert key={warning} variant="warning" role="alert">
          <AlertDescription className="break-words">{warning}</AlertDescription>
        </Alert>
      ))}
      <nav aria-label="Instruction and skill files" className="flex min-h-0 flex-1 flex-col">
        {!files.data &&
          !files.isError &&
          (online ? (
            <div className="flex flex-col gap-2 py-1" aria-busy="true">
              <span className="sr-only">Loading files…</span>
              {Array.from({ length: 6 }, (_, index) => (
                <Skeleton key={index} className="h-4" />
              ))}
            </div>
          ) : (
            <p className="text-sm">This machine is offline and no file list is cached.</p>
          ))}
        <DocumentTree
          paths={paths}
          missing={missing}
          selectedPath={selectedPath}
          filtering={!!query}
          onOpen={open}
        />
        {files.data && paths.length === 0 && (
          <EmptyState className="m-2" message="No matching files." />
        )}
      </nav>
      <div className="shrink-0 border-t border-border pt-2">
        <Input
          aria-label="New instruction or skill file path"
          placeholder={
            source.scope === "global"
              ? ".dotfiles/.agents/skills/name/SKILL.md"
              : ".agents/skills/name/SKILL.md"
          }
          className="h-8"
          value={newPath}
          onChange={(event) => setNewPath(event.target.value)}
        />
        <Button
          className={`mt-2 ${TOUCH_TARGET}`}
          size="sm"
          variant="outline"
          disabled={documentBoundary(source.scope, newPath) === null}
          onClick={() => open(newPath)}
        >
          New file
        </Button>
      </div>
    </div>
  );
}

export function DocumentsPage(props: PluginNavPanelProps & { home?: boolean }) {
  return (
    <QueryClientProvider client={queryClient}>
      <DocumentsBody {...props} />
    </QueryClientProvider>
  );
}
export function DocumentsTab(props: PluginNavPanelProps) {
  return (
    <QueryClientProvider client={queryClient}>
      <DocumentsBody {...props} list />
    </QueryClientProvider>
  );
}
