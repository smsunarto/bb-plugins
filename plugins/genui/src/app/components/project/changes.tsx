// Changes: the files changed in the reply's thread's checkout, read from BB
// (project_changes), each opening BB's own diff viewer. What a reply first
// showed is kept per block, so an old reply keeps meaning what it meant; a
// commit's changes never change and are read live.
import { useId, useState, type ReactNode } from "react";
import { experimental_Diff as HostDiff, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import {
  CHANGE_LABEL,
  CHANGE_LETTER,
  changeTotals,
  parseChangesTarget,
  parsePathFilter,
  scopeLabel,
  splitPath,
  type ChangedFile,
  type ChangeKind,
  type ChangesResult,
  type ChangesScope,
  type ChangesTarget,
  type ChangesView,
  type FilePatch,
  type PatchesResult,
} from "../../../core/components/project/project";
import type { rpcContract } from "../../../contract/rpc";
import { useUiRuntime } from "../../block/runtime";
import { formatNumber, TONE_BADGE, type Props, type Tone } from "../../block/values";
import { ErrorLine } from "../content/display";
import { FOCUS_RING } from "../inputs/inputs";
import { usePersistedState } from "../../block/usePersistedState";
import { RISE, SMOOTH_HEIGHT_CLASS, useEntrance, useSmoothHeight } from "../kit/motion";
import { ratioBlocks } from "./project-logic";
import {
  FailureLine,
  Freshness,
  FreshnessPlaceholder,
  LoadingRows,
  NeedsThread,
  Panel,
  QuietLine,
  ShowAll,
  ShowAllPlaceholder,
  useNow,
  useProjectQuery,
  useVisible,
} from "../kit/kit";
import { Badge } from "@bb-plugins/ui/badge";
import { IconButton } from "../kit/iconButton";

/** Files listed before "Show all", as Acceptance's checks. */
const COLLAPSED_FILES = 3;

const KIND_TONE: Record<ChangeKind, Tone> = {
  added: "good",
  copied: "info",
  deleted: "bad",
  modified: "warn",
  renamed: "info",
  type_changed: "neutral",
};

/** The `target` the RPC takes: null for the branch, else as written. */
function wireTarget(target: ChangesTarget): string | null {
  return target.kind === "branch"
    ? null
    : target.kind === "uncommitted"
      ? "uncommitted"
      : target.sha;
}

export function Changes({ props }: { props: Props }) {
  const { threadId, blockKey } = useUiRuntime();
  const target = parseChangesTarget(props.target);
  const paths = parsePathFilter(props.paths);
  if (!target.ok) return <ErrorLine message={target.error} />;
  if (!paths.ok) return <ErrorLine message={paths.error} />;
  if (threadId === null) {
    return (
      <NeedsThread icon="FileDiff">
        <span className="font-medium text-foreground">Changes</span> needs a thread: in a reply it
        lists the files changed in that thread's checkout
        {target.value.kind === "commit" ? ` by commit ${target.value.sha.slice(0, 7)}` : ""}.
      </NeedsThread>
    );
  }
  return (
    <ChangesPanel
      threadId={threadId}
      blockKey={blockKey}
      target={target.value}
      paths={paths.value}
    />
  );
}

function useChanges(
  threadId: string,
  blockKey: string | null,
  target: ChangesTarget,
  paths: readonly string[] | null,
) {
  const rpc = useRpc<typeof rpcContract>();
  const [ref, visible] = useVisible<HTMLDivElement>();
  // A commit cannot change: nothing to keep, nothing to refresh.
  const keep = target.kind === "commit" ? null : blockKey;
  const read = useProjectQuery<ChangesResult>(
    `changes\0${threadId}\0${keep ?? ""}\0${JSON.stringify(target)}\0${JSON.stringify(paths)}`,
    (refresh) =>
      rpc.call("project_changes", {
        threadId,
        target: wireTarget(target),
        paths: paths === null ? null : [...paths],
        blockKey: keep,
        refresh,
      }),
    { visible },
  );
  return { ref, visible, ...read };
}

function ChangesPanel({
  threadId,
  blockKey,
  target,
  paths,
}: {
  threadId: string;
  blockKey: string | null;
  target: ChangesTarget;
  paths: readonly string[] | null;
}) {
  const { ref, visible, query, refresh, retry } = useChanges(threadId, blockKey, target, paths);
  const answer = query.status === "ready" ? query.answer : null;
  const view = answer?.ok ? answer : null;
  const now = useNow(visible && view !== null && view.scope.kind !== "commit");
  return (
    <div ref={ref} className="min-w-0">
      <Panel
        label="Changes"
        header={
          <>
            {view === null ? (
              <TargetHeading target={target} loading={query.status === "loading"} />
            ) : (
              <ScopeHeading scope={view.scope} />
            )}
            {view === null ? null : <Totals view={view} />}
            {query.status === "loading" ? (
              target.kind === "commit" ? null : (
                <FreshnessPlaceholder settingUp={query.settingUp} />
              )
            ) : view === null || view.scope.kind === "commit" ? null : (
              <Freshness
                at={view.takenAt}
                stored={view.stored}
                refreshing={query.refreshing}
                onRefresh={refresh}
                now={now}
              />
            )}
          </>
        }
      >
        {answer === null ? (
          <>
            <LoadingRows label="Loading changes" row="file" rows={COLLAPSED_FILES} />
            <ShowAllPlaceholder />
          </>
        ) : !answer.ok ? (
          <FailureLine failure={answer} onRetry={retry} />
        ) : (
          <FileList threadId={threadId} target={target} view={answer} />
        )}
      </Panel>
    </div>
  );
}

/**
 * A commit's changes inside a Commits row: the same list without its own
 * frame. Commits are immutable, so this is always read live.
 */
export function CommitChanges({ threadId, sha }: { threadId: string; sha: string }) {
  const target: ChangesTarget = { kind: "commit", sha };
  const { ref, query, retry } = useChanges(threadId, null, target, null);
  const answer = query.status === "ready" ? query.answer : null;
  return (
    <div ref={ref} className="min-w-0">
      {answer === null ? (
        <LoadingRows label={`Loading the changes of ${sha.slice(0, 7)}`} row="file" rows={2} />
      ) : !answer.ok ? (
        <FailureLine failure={answer} onRetry={retry} />
      ) : (
        <CommitFiles threadId={threadId} target={target} view={answer} />
      )}
    </div>
  );
}

function CommitFiles({
  threadId,
  target,
  view: answer,
}: {
  threadId: string;
  target: ChangesTarget;
  view: ChangesView;
}) {
  return (
    <div className="min-w-0">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 px-3 pb-1 pt-1 text-xs leading-5 text-muted-foreground">
        <Totals view={answer} />
      </div>
      <FileList threadId={threadId} target={target} view={answer} />
    </div>
  );
}

function Branch({ name, base = false }: { name: string; base?: boolean }) {
  return (
    <span
      className={cn(
        "min-w-0 truncate font-mono text-[11.5px] font-medium text-foreground",
        base && "max-w-[40%] shrink-0",
      )}
      title={name}
    >
      {name}
    </span>
  );
}

/** While it loads on a phone it takes a line of its own, as the branch names that replace it do. */
function TargetHeading({ target, loading }: { target: ChangesTarget; loading: boolean }) {
  const label =
    target.kind === "uncommitted"
      ? "Uncommitted changes"
      : target.kind === "commit"
        ? `Commit ${target.sha.slice(0, 7)}`
        : "Changes";
  return (
    <span
      className={cn(
        "flex min-w-0 items-center gap-1",
        loading && target.kind !== "commit" && "max-sm:basis-full",
      )}
    >
      <Icon name="FileDiff" aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate font-medium text-foreground" title={label}>
        {label}
      </span>
    </span>
  );
}

function ScopeName({ scope }: { scope: ChangesScope }) {
  switch (scope.kind) {
    case "branch": {
      const name = scope.branch ?? (scope.head === null ? "HEAD" : `detached ${scope.head}`);
      return scope.onBase ? (
        <Branch name={name} />
      ) : (
        <>
          <Branch name={name} />
          <span className="shrink-0">vs</span>
          <Branch name={scope.base} base />
        </>
      );
    }
    case "uncommitted":
      return (
        <>
          <span className="min-w-0 truncate font-medium text-foreground">Uncommitted</span>
          {scope.branch === null ? null : (
            <>
              <span className="shrink-0">on</span>
              <Branch name={scope.branch} />
            </>
          )}
        </>
      );
    case "commit":
      return (
        <>
          <span className="shrink-0 font-mono text-[11.5px] font-medium text-foreground">
            {scope.sha.slice(0, 7)}
          </span>
          {scope.subject === null ? null : (
            <span className="min-w-0 truncate text-foreground" title={scope.subject}>
              {scope.subject}
            </span>
          )}
        </>
      );
  }
}

/** Keep the comparison together. The status can move beside the counts when space is tight. */
function ScopeHeading({ scope }: { scope: ChangesScope }) {
  const status =
    scope.kind === "branch"
      ? scope.onBase
        ? "Uncommitted"
        : "Incl. uncommitted"
      : scope.kind === "uncommitted" && scope.unborn
        ? "No commits yet"
        : null;
  return (
    <>
      <span className="flex min-w-0 max-w-full items-center gap-1" title={scopeLabel(scope)}>
        <Icon
          name={scope.kind === "commit" ? "FileDiff" : "GitBranch"}
          aria-hidden
          className="size-3.5 shrink-0"
        />
        <ScopeName scope={scope} />
      </span>
      {status === null ? null : (
        <span className="min-w-0 truncate" title={status}>
          {status}
        </span>
      )}
    </>
  );
}

function Totals({ view }: { view: ChangesView }) {
  const totals = changeTotals(view.files);
  // An empty list says so in its body; "0 files +0 −0" would only repeat it.
  if (totals.files === 0) return null;
  return (
    <span className="flex min-w-0 flex-wrap items-center gap-x-1 tabular-nums">
      <span className="whitespace-nowrap">
        {formatNumber(totals.files)} file{totals.files === 1 ? "" : "s"}
        {view.filter === null ? "" : ` of ${formatNumber(view.totalFiles)}`}
      </span>
      <span className="flex flex-wrap gap-x-1">
        <span className="text-success">+{formatNumber(totals.additions)}</span>
        <span className="text-destructive">−{formatNumber(totals.deletions)}</span>
      </span>
    </span>
  );
}

function emptySentence(view: ChangesView): string {
  if (view.filter !== null && view.totalFiles > 0)
    return `None of the ${view.totalFiles} changed files is under ${view.filter.join(", ")}.`;
  switch (view.scope.kind) {
    case "branch":
      return view.scope.onBase
        ? "No uncommitted changes."
        : `No changes against ${view.scope.base}.`;
    case "uncommitted":
      return "No uncommitted changes.";
    case "commit":
      return "This commit changes no files.";
  }
}

function FileList({
  threadId,
  target,
  view,
}: {
  threadId: string;
  target: ChangesTarget;
  view: ChangesView;
}) {
  // Kept, so an open list is still open when the reply is scrolled back to.
  const [expanded, setExpanded] = usePersistedState(
    `changes:${JSON.stringify([target, view.filter])}`,
    false,
    (stored) => (typeof stored === "boolean" ? stored : null),
  );
  const { outer, inner } = useSmoothHeight<HTMLDivElement, HTMLDivElement>();
  if (view.files.length === 0)
    return <QuietLine className="px-3 min-h-10 items-center py-2">{emptySentence(view)}</QuietLine>;
  const long = view.files.length > COLLAPSED_FILES;
  const shown = long && !expanded ? view.files.slice(0, COLLAPSED_FILES) : view.files;
  const patches = new Map(view.patches.map((patch) => [patch.path, patch]));
  return (
    <div ref={outer} className={cn("min-w-0", SMOOTH_HEIGHT_CLASS)}>
      <div ref={inner} className="min-w-0">
        {view.filter === null ? null : (
          <QuietLine
            icon="Filter"
            className="border-b border-border/60 px-3 min-h-8 items-center py-1"
          >
            Only {view.filter.join(", ")}
          </QuietLine>
        )}
        <ul aria-label="Changed files" className="m-0 flex min-w-0 list-none flex-col p-0">
          {shown.map((file) => (
            <FileRow
              key={file.path}
              threadId={threadId}
              target={target}
              file={file}
              patch={patches.get(file.path) ?? null}
              livePatches={view.livePatches}
              stored={view.stored}
            />
          ))}
        </ul>
        {long ? (
          <ShowAll
            count={view.files.length}
            noun="files"
            open={expanded}
            onClick={() => setExpanded(!expanded)}
          />
        ) : null}
        {view.listTruncated ? (
          <QuietLine icon="Info" className="border-t border-border/60 px-3 py-2">
            {view.stored
              ? "BB listed, or this snapshot kept, only part of the changed files."
              : "BB listed only part of the changed files."}
          </QuietLine>
        ) : null}
      </div>
    </div>
  );
}

function KindMark({ file }: { file: ChangedFile }) {
  const label = `${CHANGE_LABEL[file.kind]}${file.untracked ? ", untracked" : ""}`;
  return (
    <Badge
      variant={TONE_BADGE[KIND_TONE[file.kind]]}
      title={label}
      className="size-4 justify-center rounded-sm p-0 font-mono text-[10px] leading-none"
    >
      <span aria-hidden>{file.untracked ? "U" : CHANGE_LETTER[file.kind]}</span>
      <span className="sr-only">{label}</span>
    </Badge>
  );
}

/** GitHub's five blocks: the file's mix of added and removed lines. */
function RatioBar({ additions, deletions }: { additions: number; deletions: number }) {
  const blocks = ratioBlocks(additions, deletions);
  const colors = [
    ...Array<string>(blocks.added).fill("bg-success"),
    ...Array<string>(blocks.removed).fill("bg-destructive"),
    ...Array<string>(blocks.neutral).fill("bg-muted"),
  ];
  return (
    <span aria-hidden className="hidden shrink-0 gap-px min-[420px]:flex">
      {colors.map((color, index) => (
        <span key={index} className={cn("size-1.5 rounded-[1px]", color)} />
      ))}
    </span>
  );
}

function FileRow({
  threadId,
  target,
  file,
  patch,
  livePatches,
  stored,
}: {
  threadId: string;
  target: ChangesTarget;
  file: ChangedFile;
  patch: FilePatch | null;
  livePatches: boolean;
  stored: boolean;
}) {
  const { openFile } = useUiRuntime();
  const rise = useEntrance<HTMLLIElement>(RISE);
  const id = useId();
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  if (open && !mounted) setMounted(true);
  const { directory, name } = splitPath(file.path);
  const counted = file.diff !== "binary";
  return (
    <li ref={rise} className="min-w-0 border-b border-border/60 last:border-b-0">
      <div className="group/file flex min-w-0 items-center pr-2 transition-colors duration-150 hover:bg-state-hover">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-diff`}
          aria-label={`${file.path}${file.previousPath === null ? "" : ` (from ${file.previousPath})`}, ${CHANGE_LABEL[file.kind].toLowerCase()}${file.untracked ? ", untracked" : ""}, ${counted ? `${file.additions} added, ${file.deletions} removed` : "binary"}`}
          onClick={() => setOpen((value) => !value)}
          className={cn(
            "flex min-w-0 flex-1 cursor-pointer items-center gap-2 min-h-8 py-1 pl-2 pr-1 text-left max-md:min-h-11 pointer-coarse:min-h-11",
            FOCUS_RING,
          )}
        >
          <Icon
            name="ChevronRight"
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
              open && "rotate-90",
            )}
          />
          <KindMark file={file} />
          <span className="flex min-w-0 flex-1 flex-col">
            <span
              className="flex min-w-0 items-baseline font-mono text-xs leading-5"
              title={file.path}
            >
              <span className="min-w-0 truncate text-muted-foreground">{directory}</span>
              <span
                className={cn(
                  "max-w-full shrink-0 truncate text-foreground",
                  file.kind === "deleted" && "line-through decoration-muted-foreground/60",
                )}
              >
                {name}
              </span>
            </span>
            {file.previousPath === null ? null : (
              <span
                className="truncate font-mono text-[11px] leading-4 text-muted-foreground"
                title={file.previousPath}
              >
                from {file.previousPath}
              </span>
            )}
          </span>
          {counted ? (
            <span className="flex shrink-0 items-center gap-1 text-[11px] tabular-nums">
              <span className={file.additions === 0 ? "text-muted-foreground" : "text-success"}>
                +{formatNumber(file.additions)}
              </span>
              <span className={file.deletions === 0 ? "text-muted-foreground" : "text-destructive"}>
                −{formatNumber(file.deletions)}
              </span>
              <RatioBar additions={file.additions} deletions={file.deletions} />
            </span>
          ) : (
            <span className="shrink-0 text-[11px] text-muted-foreground">binary</span>
          )}
        </button>
        {openFile === null || file.kind === "deleted" ? null : (
          <IconButton
            label={`Open ${file.path}`}
            onClick={async () => {
              if (!(await openFile(file.path))) toast.error(`Couldn't open ${file.path}`);
            }}
            className="max-md:size-11 pointer-coarse:size-11 opacity-70 group-hover/file:opacity-100 focus-visible:opacity-100"
          >
            <Icon name="FileText" aria-hidden className="size-3.5" />
          </IconButton>
        )}
      </div>
      <section
        id={`${id}-diff`}
        aria-label={`Diff of ${file.path}`}
        hidden={!open}
        className={open ? "block" : "hidden"}
      >
        {mounted ? (
          <FileDiff
            threadId={threadId}
            target={target}
            file={file}
            patch={patch}
            livePatches={livePatches}
            stored={stored}
          />
        ) : null}
      </section>
    </li>
  );
}

function DiffFrame({ children }: { children: ReactNode }) {
  return (
    <div className="max-h-96 min-w-0 overflow-auto border-t border-border/60 bg-background text-xs">
      {children}
    </div>
  );
}

function FileDiff({
  threadId,
  target,
  file,
  patch,
  livePatches,
  stored,
}: {
  threadId: string;
  target: ChangesTarget;
  file: ChangedFile;
  patch: FilePatch | null;
  livePatches: boolean;
  stored: boolean;
}) {
  if (file.diff === "binary")
    return <DiffNote icon="File">Binary file: there is no text diff to show.</DiffNote>;
  if (file.diff === "too-large")
    return <DiffNote icon="Info">BB doesn't show this diff: the file is too large.</DiffNote>;
  if (patch !== null) return <PatchView patch={patch} />;
  if (!livePatches) {
    return (
      <DiffNote icon="Info">
        {stored
          ? "This diff was too large to keep with the snapshot. Refresh to see the current one."
          : "BB sent no diff for this file."}
      </DiffNote>
    );
  }
  return <LivePatch threadId={threadId} target={target} path={file.path} />;
}

/** Where a diff would be. */
function DiffBox({ children }: { children: ReactNode }) {
  return <div className="border-t border-border/60 bg-surface-recessed/50">{children}</div>;
}

function DiffNote({ icon, children }: { icon: string; children: ReactNode }) {
  return (
    <DiffBox>
      <QuietLine icon={icon} className="px-3 py-2">
        {children}
      </QuietLine>
    </DiffBox>
  );
}

function PatchView({ patch }: { patch: FilePatch }) {
  if (patch.patch.trim() === "")
    return <DiffNote icon="Info">No line changes: only the file's mode or name changed.</DiffNote>;
  return (
    <>
      <DiffFrame>
        <HostDiff patch={patch.patch} path={patch.path} overflow="scroll" />
      </DiffFrame>
      {patch.truncated ? (
        <DiffNote icon="Info">BB shortened this diff; open the file for all of it.</DiffNote>
      ) : null}
    </>
  );
}

function LivePatch({
  threadId,
  target,
  path,
}: {
  threadId: string;
  target: ChangesTarget;
  path: string;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [ref, visible] = useVisible<HTMLDivElement>();
  const { query, retry } = useProjectQuery<PatchesResult>(
    `patch\0${threadId}\0${JSON.stringify(target)}\0${path}`,
    () => rpc.call("project_patches", { threadId, target: wireTarget(target), paths: [path] }),
    { visible },
  );
  return (
    <div ref={ref} className="min-w-0">
      {query.status === "loading" ? (
        <LoadingRows label={`Loading the diff of ${path}`} row="file" rows={2} />
      ) : (
        <PatchAnswer answer={query.answer} path={path} retry={retry} />
      )}
    </div>
  );
}

function PatchAnswer({
  answer,
  path,
  retry,
}: {
  answer: PatchesResult;
  path: string;
  retry: () => void;
}) {
  if (!answer.ok)
    return (
      <DiffBox>
        <FailureLine failure={answer} onRetry={retry} />
      </DiffBox>
    );
  const patch = answer.patches.find((candidate) => candidate.path === path);
  return patch === undefined ? (
    <DiffNote icon="Info">BB has no diff for this file any more.</DiffNote>
  ) : (
    <PatchView patch={patch} />
  );
}
