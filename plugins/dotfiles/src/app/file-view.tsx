import { useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement } from "react";
import { Alert, AlertAction, AlertDescription } from "@bb-plugins/ui/alert";
import { Badge, type BadgeProps } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { DelayedLoading } from "@bb-plugins/ui/delayed-loading";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { buildDiff } from "./diff.ts";
import {
  experimental_Diff as Diff,
  experimental_SourceCode as SourceCode,
} from "@get-bb/plugin-sdk/app";
import type { RepoPath } from "./route.ts";
import { useTasks, type TaskHost, type Tasks } from "./tasks.ts";
import { useFileEditor, type ReadyFileEditor } from "./use-file-editor.ts";
import { deferredEditor } from "@bb-plugins/markdown-editor/deferred-editor";

export interface FileViewProps {
  /** The machine the file is read from and saved to. */
  readonly host: TaskHost;
  readonly path: RepoPath;
  readonly onBack?: () => void;
}

export function FileView({ host, path, onBack }: FileViewProps): ReactElement {
  const editor = useFileEditor(host.id, path);
  const tasks = useTasks();

  if (editor.status === "loading") {
    // A read usually takes a moment. A skeleton that flashes for it costs more
    // attention than the wait does, so it shows only for a slow read; the
    // header keeps its place either way.
    return (
      <div className="flex min-h-0 flex-1 flex-col" aria-busy="true" aria-label={`Loading ${path}`}>
        <div className="flex min-h-11 items-center border-b border-border px-4 py-2">
          <div className="truncate font-mono text-sm text-foreground" title={path}>
            {path}
          </div>
        </div>
        <DelayedLoading>
          <div className="flex flex-col gap-2 p-4">
            <Skeleton className="h-4 w-3/4" />
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        </DelayedLoading>
      </div>
    );
  }
  if (editor.status === "error") {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <Alert variant="destructive" className="max-w-md">
          <AlertDescription>{editor.message}</AlertDescription>
          <AlertAction>
            <Button size="sm" variant="outline" onClick={editor.retry}>
              Retry
            </Button>
          </AlertAction>
        </Alert>
      </div>
    );
  }
  return <ReadyFileView host={host} path={path} editor={editor} tasks={tasks} onBack={onBack} />;
}

function saveStatusLabel(editor: ReadyFileEditor): string {
  if (editor.conflict) return "Conflict";
  if (editor.saving) return "Saving…";
  if (editor.dirty) return "Unsaved changes";
  return "Saved";
}

function saveStatusVariant(editor: ReadyFileEditor): BadgeProps["variant"] {
  if (editor.conflict) return "danger";
  if (editor.saving) return "secondary";
  if (editor.dirty) return "warning";
  return "secondary";
}

function ReadyFileView({
  host,
  path,
  editor,
  tasks,
  onBack,
}: {
  readonly host: TaskHost;
  readonly path: RepoPath;
  readonly editor: ReadyFileEditor;
  readonly tasks: Tasks;
  readonly onBack?: () => void;
}): ReactElement {
  const [view, setView] = useState<"source" | "diff">("source");
  const diffSection = useRef<HTMLElement>(null);
  const diffLayout = useSplitWhenWide(diffSection);
  const isCompactViewport = useIsCompactViewport();
  // Source is hidden in Diff mode. Typing in Source needs no deferred preview render.
  const diff = useMemo(
    () => (view === "diff" ? buildDiff(path, editor.headContent, editor.content) : null),
    [editor.content, editor.headContent, path, view],
  );

  return (
    <div
      role="presentation"
      className="flex min-h-0 flex-1 flex-col max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key === "s") {
          event.preventDefault();
          editor.flush();
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-2 border-b border-border px-4 py-2">
        <div className="flex min-w-0 flex-1 basis-full items-center gap-2 sm:basis-auto">
          {onBack !== undefined && (
            <Button size="sm" variant="ghost" className="-ml-2 shrink-0" onClick={onBack}>
              <Icon name="ChevronLeft" />
              Files
            </Button>
          )}
          <div className="min-w-0 flex-1 truncate font-mono text-sm text-foreground" title={path}>
            {path}
          </div>
          <Badge
            aria-live="polite"
            variant={saveStatusVariant(editor)}
            className="shrink-0 sm:hidden"
          >
            {saveStatusLabel(editor)}
          </Badge>
        </div>
        <div className="flex w-full flex-wrap items-center justify-between gap-2 sm:ml-auto sm:w-auto sm:justify-end">
          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            aria-label="File view"
            value={view}
            onValueChange={(value) => {
              if (value === "source" || value === "diff") setView(value);
            }}
          >
            <ToggleGroupItem value="source">Source</ToggleGroupItem>
            <ToggleGroupItem value="diff">Diff</ToggleGroupItem>
          </ToggleGroup>
          <div className="flex items-center gap-2">
            {editor.dirty && !editor.conflict && (
              <Button size="sm" onClick={editor.flush} disabled={editor.saving}>
                Save
              </Button>
            )}
            {!editor.conflict && (
              <Button
                size="sm"
                variant="outline"
                onMouseDown={keepEditorFocus}
                onClick={editor.reload}
                disabled={editor.saving}
              >
                Reload
              </Button>
            )}
            <Badge
              aria-live="polite"
              variant={saveStatusVariant(editor)}
              className="hidden sm:inline-flex"
            >
              {saveStatusLabel(editor)}
            </Badge>
          </div>
        </div>
      </div>

      {editor.conflict && (
        <div className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-destructive">
          <p className="min-w-0 flex-1">
            {editor.restoredDraft
              ? "Draft restored. Reload to discard it or overwrite the file on disk."
              : "Changed on disk."}
          </p>
          <Button size="sm" variant="outline" disabled={editor.saving} onClick={editor.reload}>
            Reload
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={editor.saving}
            onClick={editor.overwrite}
          >
            Overwrite
          </Button>
        </div>
      )}
      {tasks.renderStale && (
        <div className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-warning-text">
          <span className="flex-1">Rendered files are stale.</span>
          <Button
            size="sm"
            variant="outline"
            disabled={tasks.current?.status === "running"}
            onClick={() => tasks.run("render", host)}
          >
            Run render
          </Button>
        </div>
      )}
      {editor.restoredDraft && !editor.conflict && (
        <output className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-warning-text">
          <span className="flex-1">
            Restored changes that were not saved when you last left this file.
          </span>
          <Button size="sm" variant="outline" onMouseDown={keepEditorFocus} onClick={editor.reload}>
            Discard
          </Button>
          <Button size="sm" variant="outline" onClick={editor.flush}>
            Save
          </Button>
        </output>
      )}
      {editor.saveError !== null && (
        <div
          role="alert"
          className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-destructive"
        >
          <span className="min-w-0 flex-1">
            Not saved on {host.name}: {editor.saveError}
          </span>
          <Button size="sm" variant="outline" onClick={editor.flush} disabled={editor.saving}>
            Retry
          </Button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        <section className={`flex min-h-0 flex-1 flex-col ${view === "source" ? "" : "hidden"}`}>
          <WorkingFileEditor
            path={path}
            value={editor.content}
            onChange={editor.setContent}
            onSave={editor.flush}
            lineWrap={isCompactViewport}
          />
        </section>
        <section
          ref={diffSection}
          className={`min-h-0 flex-1 overflow-auto pb-[max(1rem,var(--plugin-page-bottom-inset,env(safe-area-inset-bottom,0px)))] ${view === "diff" ? "" : "hidden"}`}
        >
          {view === "diff" &&
            (diff ? (
              <Diff {...diff} path={path} view={diffLayout} overflow="wrap" />
            ) : (
              <>
                <p className="border-b border-border px-4 py-2 text-xs text-muted-foreground">
                  {editor.headContent === null
                    ? "No committed version to compare against."
                    : "No changes from the last commit."}
                </p>
                <SourceCode content={editor.content} path={path} overflow="wrap" />
              </>
            ))}
        </section>
      </div>
    </div>
  );
}

/**
 * A pointer press on Discard must not move focus out of the editor first: the
 * editor saves on blur, which would write the very draft being discarded.
 */
function keepEditorFocus(event: { preventDefault(): void }): void {
  event.preventDefault();
}

/** Side by side needs room for two columns of code; narrower panes read inline. */
const SPLIT_DIFF_MIN_WIDTH_PX = 640;

/** `split` while `element` is at least 40rem wide, else `unified`, from ResizeObserver entries. */
function useSplitWhenWide(element: { readonly current: HTMLElement | null }): "split" | "unified" {
  const [layout, setLayout] = useState<"split" | "unified">("split");
  useEffect(() => {
    const node = element.current;
    // Test DOMs have no ResizeObserver; every browser bb supports does.
    if (node === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry?.contentBoxSize[0]?.inlineSize;
      // A hidden section measures 0; keep the last layout until it shows again.
      if (width === undefined || width === 0) return;
      setLayout(width >= SPLIT_DIFF_MIN_WIDTH_PX ? "split" : "unified");
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [element]);
  return layout;
}

const WorkingFileEditor = deferredEditor(() =>
  import("./working-file-editor.tsx").then((module) => module.WorkingFileEditor),
);
