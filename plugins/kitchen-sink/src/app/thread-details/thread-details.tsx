import {
  experimental_DetailRow as DetailRow,
  experimental_ThreadContextCardRow as CardRow,
  experimental_copyToClipboard as copyToClipboard,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
  useSdk,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadInfoProps,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { QueryClientProvider } from "@tanstack/react-query";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import { toast } from "sonner";

import type { ProjectScript, ProjectScriptEdit } from "../../shared/thread-details.ts";
import { Button } from "@bb-plugins/ui/button";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { ShareIcon } from "@bb-plugins/ui/share-button";
import { canShare } from "@bb-plugins/ui/lib/native-shell";
import {
  resolveCommandThreadSharePayload,
  threadSharePayload,
  useThreadShare,
} from "../lib/share-thread.ts";
import { queryClient } from "../query.ts";
import {
  queryKey,
  useKitchenSinkRpc,
  useRpcMutation as usePluginMutation,
  useRpcQuery,
} from "../rpc.ts";
import {
  LoadingLabel,
  LoadingValue,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  RowMenu,
} from "./rows.tsx";
import { ScriptDialog, type ScriptDraft } from "./script-dialog.tsx";
import { DevServersCardRows } from "../worktree-lifecycle/dev-servers-row.tsx";
import { unknownMachineIcon, useWorkplace, type Checkout, type Machine } from "./workplace.tsx";

type CardProps = ExperimentalThreadContextCardProps;

/** bb's thread context card rows for the thread's machine and the project's scripts. */
export function WorkspaceRows(props: CardProps) {
  return (
    <QueryClientProvider client={queryClient}>
      <Workspace key={props.threadId} {...props} />
    </QueryClientProvider>
  );
}

/** What the card knows about the project's scripts; edits are offered only from a confirmed list. */
export type ScriptsState =
  | { state: "loading" }
  | { state: "failed"; message: string; retry(): void }
  | { state: "ready"; scripts: readonly ProjectScript[] };

/*
 * bb unmounts the card's rows whenever its narrow-pane popover closes, which a
 * row click does, and when the pane crosses the wide/narrow breakpoint. State
 * that must outlive one mount lives here, keyed by thread, and the script
 * editor renders from an app overlay rather than from the rows.
 */
const lastRunByThread = new Map<string, string>();

/**
 * Threads whose scripts row takes focus on its next render: a delete closes the
 * dialog and can remove the menu trigger focus was meant to return to.
 */
const focusScriptsRowFor = new Set<string>();

function requestScriptsRowFocus(threadId: string) {
  focusScriptsRowFor.add(threadId);
  // A row that is not on screen (bb's narrow-pane popover closed) must not grab focus later.
  setTimeout(() => focusScriptsRowFor.delete(threadId), 1_000);
}

/** The scripts row's own button, found by the marker its label carries. */
function scriptsRowButton(threadId: string): HTMLElement | null {
  for (const marker of document.querySelectorAll<HTMLElement>("[data-kitchen-sink-scripts-row]"))
    if (marker.dataset.kitchenSinkScriptsRow === threadId) return marker.closest("button");
  return null;
}

/** Focus the scripts menu, else the scripts row. */
function focusScriptsRow(threadId: string, menu: HTMLElement | null) {
  (menu?.isConnected ? menu : scriptsRowButton(threadId))?.focus();
}

interface ScriptEditorRequest {
  threadId: string;
  projectId: string;
  projectName: string | null;
  /** The script being edited, or null to add one. */
  script: ProjectScript | null;
  /** Resolves the focus target when the dialog closes, after the rows re-render. */
  returnFocus(): HTMLElement | null;
}

let editorRequest: ScriptEditorRequest | null = null;
const editorListeners = new Set<() => void>();
function setEditorRequest(request: ScriptEditorRequest | null) {
  editorRequest = request;
  for (const listener of editorListeners) listener();
}
function subscribeEditor(listener: () => void) {
  editorListeners.add(listener);
  return () => editorListeners.delete(listener);
}

function Workspace({ threadId, projectId, environment }: CardProps) {
  const { thread, projects, probes, checkout, machine, loading } = useWorkplace(threadId);
  if (!thread && !loading) return null;
  const projectName = projects.find((candidate) => candidate.id === projectId)?.name ?? null;
  return (
    <>
      {probes}
      <WorkspaceCardRows
        // One instance per checkout, so a launch in flight survives link changes.
        key={checkout?.environmentId ?? "none"}
        threadId={threadId}
        projectId={projectId}
        projectName={projectName}
        checkout={checkout}
        machine={machine}
        // Before the thread is listed, only bb's `environment` says that it has a checkout.
        loading={loading && (thread !== null || environment !== null)}
      />
      <ShareThreadRow threadId={threadId} thread={thread} />
      {/* Last, so servers found by the first check move none of the rows above. */}
      {checkout || loading ? (
        <DevServersCardRows threadId={threadId} environmentId={checkout?.environmentId ?? null} />
      ) : null}
    </>
  );
}

function WorkspaceCardRows({
  threadId,
  projectId,
  projectName,
  checkout,
  machine,
  loading,
}: {
  threadId: string;
  projectId: string;
  projectName: string | null;
  checkout: Checkout | null;
  machine: Machine | null | undefined;
  loading: boolean;
}) {
  const [lastRunId, setLastRunId] = useState(() => lastRunByThread.get(threadId) ?? null);
  const scriptsMenu = useRef<HTMLButtonElement>(null);
  const scriptsState = useProjectScripts(projectId, checkout !== null);
  return (
    <>
      <MachineRow machine={machine} checkout={checkout} threadId={threadId} />
      {checkout ? (
        <ScriptsRow
          threadId={threadId}
          scripts={scriptsState}
          lastRunId={lastRunId}
          menuRef={scriptsMenu}
          checkout={checkout}
          onRun={(scriptId) => {
            lastRunByThread.set(threadId, scriptId);
            setLastRunId(scriptId);
          }}
          onEdit={(script) =>
            setEditorRequest({
              threadId,
              projectId,
              projectName,
              script,
              returnFocus: returnFocusFor(threadId, scriptsMenu),
            })
          }
        />
      ) : loading ? (
        <LoadingScriptsRow />
      ) : null}
    </>
  );
}

function LoadingScriptsRow() {
  return <CardRow icon="Play" label={<LoadingLabel>Loading scripts…</LoadingLabel>} />;
}

/**
 * Where focus returns when the script editor closes: the scripts menu after an
 * edit, the row that was clicked after Add, else the scripts row itself.
 */
function returnFocusFor(threadId: string, menu: RefObject<HTMLButtonElement | null>) {
  const opener =
    menu.current ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  return () => {
    if (opener?.isConnected) return opener;
    if (menu.current?.isConnected) return menu.current;
    return scriptsRowButton(threadId);
  };
}

/** The project's scripts, read while the rows need them. */
function useProjectScripts(projectId: string, enabled: boolean): ScriptsState {
  const scripts = useRpcQuery("projectScripts", { projectId }, { enabled, staleTime: 30_000 });
  return scripts.data
    ? { state: "ready", scripts: scripts.data.scripts }
    : scripts.isError
      ? { state: "failed", message: scripts.error.message, retry: () => void scripts.refetch() }
      : { state: "loading" };
}

/** App overlay: the open script editor, which outlives the card rows that opened it. */
export function ScriptEditorOverlay() {
  const request = useSyncExternalStore(subscribeEditor, () => editorRequest);
  if (!request) return null;
  return (
    <QueryClientProvider client={queryClient}>
      <ScriptEditor key={`${request.threadId}:${request.script?.id ?? "new"}`} request={request} />
    </QueryClientProvider>
  );
}

function ScriptEditor({ request }: { request: ScriptEditorRequest }) {
  const { projectId, script, threadId } = request;
  const rpc = useKitchenSinkRpc();
  const save = usePluginMutation("saveProjectScript", {
    onSuccess: (result) => {
      const key = queryKey("projectScripts", { projectId });
      if (result.unread) void queryClient.resetQueries({ queryKey: key });
      else queryClient.setQueryData(key, { scripts: result.scripts });
    },
  });
  const close = () => setEditorRequest(null);
  const saveEdit = (edit: ProjectScriptEdit, done: (before: readonly ProjectScript[]) => void) => {
    const before =
      queryClient.getQueryData<{ scripts: ProjectScript[] }>(
        queryKey("projectScripts", { projectId }),
      )?.scripts ?? [];
    save.mutate(
      { projectId, edit },
      {
        onSuccess: () => {
          close();
          done(before);
        },
        onError: (error) =>
          toast.error("Could not save the script", { description: error.message }),
      },
    );
  };
  return (
    <ScriptDialog
      script={script}
      projectName={request.projectName}
      pending={save.isPending}
      returnFocus={request.returnFocus}
      onClose={close}
      onDelete={() => {
        if (!script) return;
        saveEdit({ kind: "delete", scriptId: script.id }, (before) => {
          requestScriptsRowFocus(threadId);
          const index = Math.max(
            0,
            before.findIndex((candidate) => candidate.id === script.id),
          );
          // Scripts are shared by every thread in the project, so a mis-tap must be reversible.
          toast.success(`Deleted ${script.name}`, {
            // Long enough to notice the mistake and reach Undo.
            duration: 10_000,
            action: {
              label: "Undo",
              onClick: () => void restoreScript(rpc, projectId, script, index),
            },
          });
        });
      }}
      onSave={(draft: ScriptDraft) =>
        saveEdit(
          { kind: "upsert", script: { id: script?.id ?? crypto.randomUUID(), ...draft } },
          () => toast.success(script ? `Saved ${draft.name}` : `Added ${draft.name}`),
        )
      }
    />
  );
}

/** Undo a delete: put the script back where it was in the project's list. */
async function restoreScript(
  rpc: ReturnType<typeof useKitchenSinkRpc>,
  projectId: string,
  script: ProjectScript,
  index: number,
) {
  try {
    const result = await rpc.call("saveProjectScript", {
      projectId,
      edit: { kind: "upsert", script, index },
    });
    queryClient.setQueryData(queryKey("projectScripts", { projectId }), result);
    toast.success(`Restored ${script.name}`);
  } catch (error) {
    toast.error(`Could not restore ${script.name}`, { description: errorMessage(error) });
  }
}

/**
 * Threads with a terminal launch in flight. One guard per thread, outside the
 * rows: they remount when the chosen checkout or a narrow pane's popover
 * changes, and a launch must not become clickable again until it settles.
 */
const launchingThreads = new Set<string>();
const launchListeners = new Set<() => void>();

function setLaunching(threadId: string, launching: boolean) {
  if (launching) launchingThreads.add(threadId);
  else launchingThreads.delete(threadId);
  for (const listener of launchListeners) listener();
}

function subscribeLaunches(listener: () => void) {
  launchListeners.add(listener);
  return () => launchListeners.delete(listener);
}

/**
 * A terminal pending to open, so a slow host is not asked twice; one that cannot
 * be shown is closed. A linked checkout is named, since bb refuses to guess
 * among several.
 */
function useThreadTerminal(threadId: string, checkout: Checkout | null) {
  const sdk = useSdk();
  const rpc = useKitchenSinkRpc();
  const navigate = useBbNavigate();
  const pending = useSyncExternalStore(subscribeLaunches, () => launchingThreads.has(threadId));
  const open = async (
    options: { title?: string; command?: string; script?: ProjectScript },
    failure: string,
  ): Promise<void> => {
    if (launchingThreads.has(threadId)) return;
    setLaunching(threadId, true);
    let unopened: string | undefined;
    try {
      const terminal = await sdk.terminals.create({
        scope: {
          kind: "thread",
          threadId,
          ...(checkout?.linked ? { environmentId: checkout.environmentId } : {}),
        },
        cols: 120,
        rows: 32,
        ...(options.title ? { title: options.title } : {}),
        ...(options.command ? { start: { mode: "command", command: options.command } } : {}),
      });
      unopened = terminal.id;
      if (options.script?.stopOnSettle) {
        const result = await rpc.call("recordScriptTerminal", {
          threadId,
          scriptId: options.script.id,
          terminalId: terminal.id,
          stopOnSettle: true,
        });
        if (result.settled) {
          unopened = undefined;
          return;
        }
      }
      if (await navigate.experimental_openTerminal({ terminalId: terminal.id })) {
        unopened = undefined;
        if (options.script?.autoOpenPreview && options.script.previewUrl) {
          navigate.openUrl(options.script.previewUrl);
        }
        return;
      }
      toast.error("This view has no terminal panel.", {
        description: "Open the thread in the main window to use a terminal.",
      });
    } catch (error) {
      toast.error(failure, { description: errorMessage(error) });
    } finally {
      // A failed registration or an unavailable panel must not orphan a script.
      if (unopened) {
        try {
          await sdk.terminals.close({ terminalId: unopened, mode: "force" });
        } catch (error) {
          toast.error("Could not close the terminal.", { description: errorMessage(error) });
        }
      }
      setLaunching(threadId, false);
    }
  };
  return { pending, open };
}

function MachineRow({
  machine,
  checkout,
  threadId,
}: {
  machine: Machine | null | undefined;
  checkout: Checkout | null;
  threadId: string;
}) {
  const terminal = useThreadTerminal(threadId, checkout);
  const name = machine === undefined ? undefined : (machine?.name ?? "No machine");
  return (
    <CardRow
      icon={machine?.icon ?? unknownMachineIcon()}
      label={name ?? <LoadingLabel>Loading…</LoadingLabel>}
      title={checkout?.path ?? name}
      action={
        checkout ? (
          <RowMenu label="Checkout actions">
            <MenuLabel>{checkout.isWorktree ? "Worktree" : "Checkout"}</MenuLabel>
            {checkout.path ? (
              <MenuItem
                icon="Copy"
                detail={checkout.path}
                // A path's useful end is its last folders.
                truncateDetail="start"
                onSelect={() => void copy(checkout.path!, "Copied the path")}
              >
                Copy path
              </MenuItem>
            ) : null}
            <MenuItem
              icon="Terminal"
              disabled={terminal.pending}
              onSelect={() => void terminal.open({}, "Could not open a terminal")}
            >
              Open terminal
            </MenuItem>
          </RowMenu>
        ) : undefined
      }
    />
  );
}

/** Thread Info panel row (`i` tab) for running/managing project scripts on mobile & desktop. */
export function ScriptsInfoRow(props: ExperimentalThreadInfoProps) {
  return (
    <QueryClientProvider client={queryClient}>
      <ScriptsInfoRowContent key={props.threadId} {...props} />
    </QueryClientProvider>
  );
}

function ScriptsInfoRowContent({ threadId, projectId }: ExperimentalThreadInfoProps) {
  const { projects, probes, checkout, loading } = useWorkplace(threadId);
  const projectName = projects.find((candidate) => candidate.id === projectId)?.name ?? null;
  return (
    <>
      {probes}
      {checkout ? (
        <ScriptsInfoRowBody
          // One instance per checkout, so a launch in flight survives link changes.
          key={checkout.environmentId}
          threadId={threadId}
          projectId={projectId}
          projectName={projectName}
          checkout={checkout}
        />
      ) : loading ? (
        <LoadingScriptsInfoRow />
      ) : null}
    </>
  );
}

function LoadingScriptsInfoRow() {
  return (
    <DetailRow icon="Play" label="Scripts">
      <LoadingValue className="h-3 w-28">Loading scripts…</LoadingValue>
    </DetailRow>
  );
}

function ScriptsInfoRowBody({
  threadId,
  projectId,
  projectName,
  checkout,
}: {
  threadId: string;
  projectId: string;
  projectName: string | null;
  checkout: Checkout;
}) {
  const [lastRunId, setLastRunId] = useState(() => lastRunByThread.get(threadId) ?? null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const scriptsState = useProjectScripts(projectId, true);
  const terminal = useThreadTerminal(threadId, checkout);
  const openEditor = (script: ProjectScript | null) =>
    setEditorRequest({
      threadId,
      projectId,
      projectName,
      script,
      returnFocus: () =>
        menuRef.current ??
        (document.activeElement instanceof HTMLElement ? document.activeElement : null),
    });

  if (scriptsState.state === "loading") return <LoadingScriptsInfoRow />;
  if (scriptsState.state === "failed") {
    return (
      <DetailRow icon="Play" label="Scripts">
        <Button
          type="button"
          variant="plain"
          size="sm"
          className="h-auto px-0 py-0 text-left text-[length:inherit] font-normal text-muted-foreground max-md:pointer-coarse:min-h-11"
          onClick={scriptsState.retry}
        >
          Scripts unavailable · Retry
        </Button>
      </DetailRow>
    );
  }
  const { scripts } = scriptsState;
  const run = (script: ProjectScript) => {
    lastRunByThread.set(threadId, script.id);
    setLastRunId(script.id);
    void terminal.open(
      { title: script.name, command: script.command, script },
      `Could not run ${script.name}`,
    );
  };
  const preferred = scripts.find((script) => script.id === lastRunId) ?? scripts[0];
  return (
    <DetailRow icon="Play" label="Scripts">
      <div className="flex min-w-0 items-center justify-between gap-2">
        {preferred ? (
          <Button
            type="button"
            variant="plain"
            size="sm"
            disabled={terminal.pending}
            className="h-auto min-w-0 flex-1 justify-start truncate px-0 py-0 text-left text-[length:inherit] font-normal text-foreground max-md:pointer-coarse:min-h-11"
            onClick={() => run(preferred)}
          >
            Run {preferred.name}
          </Button>
        ) : (
          <Button
            type="button"
            variant="plain"
            size="sm"
            className="h-auto min-w-0 flex-1 justify-start truncate px-0 py-0 text-left text-[length:inherit] font-normal text-foreground max-md:pointer-coarse:min-h-11"
            onClick={() => openEditor(null)}
          >
            Add project script
          </Button>
        )}
        {preferred ? (
          <RowMenu label="Project scripts" triggerRef={menuRef}>
            <ScriptMenuItems
              scripts={scripts}
              pending={terminal.pending}
              onRun={run}
              onEdit={openEditor}
            />
          </RowMenu>
        ) : null}
      </div>
    </DetailRow>
  );
}

/** Thread Info panel row (`i` tab, visible on phone and desktop) for sharing the thread's URL. */
export function ShareThreadInfoRow(props: ExperimentalThreadInfoProps) {
  const available = useMemo(() => canShare(), []);
  if (!available) return null;
  return <ShareThreadInfoRowContent {...props} />;
}

function ShareThreadInfoRowContent({ threadId }: ExperimentalThreadInfoProps) {
  const thread = useSidebarThreads().threads.find((candidate) => candidate.id === threadId) ?? null;
  const { onShare } = useThreadLink(threadId, thread);
  if (onShare === null) return null;
  return (
    <DetailRow icon="Link" label="Link">
      <Button
        type="button"
        variant="plain"
        size="sm"
        onClick={onShare}
        // The Button sizes its glyph by descendant rule, which beats a class on the
        // glyph: size it from here, at the 12px of the panel's other row icons.
        className="h-auto min-w-0 max-w-full justify-start gap-1.5 border-0 px-0 py-0 text-left text-[length:inherit] font-normal leading-[inherit] text-foreground hover:text-foreground/80 [&_svg]:size-3 max-md:pointer-coarse:min-h-11 max-md:pointer-coarse:-my-2.5 max-md:pointer-coarse:py-2 max-md:pointer-coarse:[&_svg]:size-4"
      >
        <span className="truncate">Share thread link</span>
        <ShareIcon className="shrink-0 text-muted-foreground" />
      </Button>
    </DetailRow>
  );
}

/** The thread's link, which bb gives before its thread list has loaded. */
function useThreadLink(threadId: string, thread: PluginSidebarThread | null) {
  const navigate = useBbNavigate();
  const payload = useMemo(
    () =>
      thread
        ? threadSharePayload({ href: thread.href, title: thread.displayTitle })
        : resolveCommandThreadSharePayload(threadId, navigate),
    [threadId, thread, navigate],
  );
  return { payload, onShare: useThreadShare(payload) };
}

function ShareThreadRow({
  threadId,
  thread,
}: {
  threadId: string;
  thread: PluginSidebarThread | null;
}) {
  const { payload, onShare } = useThreadLink(threadId, thread);
  if (onShare === null || payload === null) return null;
  return (
    <CardRow
      leading={<ShareIcon className="size-3.5 shrink-0 max-md:pointer-coarse:size-4" />}
      label="Share thread link"
      title={payload.url}
      onClick={onShare}
    />
  );
}

/** The dropdown mounts its children on open. Keep both script lists behind that boundary. */
function ScriptMenuItems({
  scripts,
  pending,
  onRun,
  onEdit,
}: {
  scripts: readonly ProjectScript[];
  pending: boolean;
  onRun(script: ProjectScript): void;
  onEdit(script: ProjectScript | null): void;
}) {
  return (
    <>
      <MenuLabel>Run</MenuLabel>
      {scripts.map((script) => (
        <MenuItem
          key={script.id}
          icon="Play"
          detail={script.command}
          disabled={pending}
          onSelect={() => onRun(script)}
        >
          {script.name}
        </MenuItem>
      ))}
      <MenuSeparator />
      {scripts.map((script) => (
        <MenuItem key={`edit-${script.id}`} icon="Edit" onSelect={() => onEdit(script)}>
          Edit {script.name}
        </MenuItem>
      ))}
      <MenuItem icon="Plus" onSelect={() => onEdit(null)}>
        Add project script
      </MenuItem>
    </>
  );
}

function ScriptsRow({
  threadId,
  scripts: state,
  lastRunId,
  menuRef,
  checkout,
  onRun,
  onEdit,
}: {
  threadId: string;
  scripts: ScriptsState;
  lastRunId: string | null;
  menuRef: RefObject<HTMLButtonElement | null>;
  checkout: Checkout;
  onRun(scriptId: string): void;
  onEdit(script: ProjectScript | null): void;
}) {
  const terminal = useThreadTerminal(threadId, checkout);
  const isCoarse = usePointerCoarse();
  const scriptsList = state.state === "ready" ? state.scripts : null;
  useEffect(() => {
    // After a delete, the row re-renders without the script; give it focus back.
    if (scriptsList === null || !focusScriptsRowFor.has(threadId)) return;
    focusScriptsRowFor.delete(threadId);
    focusScriptsRow(threadId, menuRef.current);
  }, [scriptsList, threadId, menuRef]);
  if (state.state === "loading") return <LoadingScriptsRow />;
  if (state.state === "failed") {
    return (
      <>
        <CardRow
          icon="Play"
          label={<Muted>Scripts unavailable</Muted>}
          title={state.message}
          trailing="Retry"
          onClick={state.retry}
        />
        {isCoarse && state.message ? (
          <p className="m-0 whitespace-normal break-words pb-1 pl-7 pr-2 text-[11px] leading-4 text-muted-foreground">
            {state.message}
          </p>
        ) : null}
      </>
    );
  }
  const { scripts } = state;
  const run = (script: ProjectScript) => {
    onRun(script.id);
    void terminal.open(
      { title: script.name, command: script.command, script },
      `Could not run ${script.name}`,
    );
  };
  const preferred = scripts.find((script) => script.id === lastRunId) ?? scripts[0];
  if (!preferred) {
    return (
      <CardRow
        icon="Plus"
        label={<ScriptsRowLabel threadId={threadId}>Add project script</ScriptsRowLabel>}
        onClick={() => onEdit(null)}
      />
    );
  }
  return (
    <CardRow
      icon="Play"
      label={<ScriptsRowLabel threadId={threadId}>{`Run ${preferred.name}`}</ScriptsRowLabel>}
      title={preferred.command}
      disabled={terminal.pending}
      onClick={() => run(preferred)}
      action={
        <RowMenu label="Project scripts" triggerRef={menuRef}>
          <ScriptMenuItems
            scripts={scripts}
            pending={terminal.pending}
            onRun={run}
            onEdit={onEdit}
          />
        </RowMenu>
      }
    />
  );
}

/** The scripts row's label, marked so focus can find the row's button after a delete. */
function ScriptsRowLabel({ threadId, children }: { threadId: string; children: ReactNode }) {
  return <span data-kitchen-sink-scripts-row={threadId}>{children}</span>;
}

function Muted({ children }: { children: ReactNode }) {
  return <span className="text-muted-foreground">{children}</span>;
}

async function copy(text: string, done: string) {
  const ok = await copyToClipboard({ text }).catch(() => false);
  if (ok) toast.success(done);
  else toast.error("Could not copy to the clipboard.");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
