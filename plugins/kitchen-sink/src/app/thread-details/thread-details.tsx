import {
  experimental_DetailRow as DetailRow,
  experimental_ThreadContextCardRow as CardRow,
  experimental_copyToClipboard as copyToClipboard,
  experimental_machineIconName as machineIconName,
  experimental_useEnvironment as useEnvironment,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
  useSdk,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadInfoProps,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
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
import { DelayedLoading } from "@bb-plugins/ui/delayed-loading";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { ShareIcon } from "@bb-plugins/ui/share-button";
import { canShare } from "@bb-plugins/ui/lib/native-shell";
import { threadSharePayload, useThreadShare } from "../lib/share-thread.ts";
import { queryClient } from "../query.ts";
import {
  queryKey,
  useKitchenSinkRpc,
  useRpcMutation as usePluginMutation,
  useRpcQuery,
} from "../rpc.ts";
import { MenuItem, MenuLabel, MenuSeparator, RowMenu } from "./rows.tsx";
import { ScriptDialog, type ScriptDraft } from "./script-dialog.tsx";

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

/**
 * Where the thread's work lives. A thread that runs in no environment of its
 * own (a bb harness thread on the bb server) works in the environments it made
 * or had attached; the first of those is a ready one whenever any is.
 */
interface Checkout {
  environmentId: string;
  path: string | null;
  isWorktree: boolean | null;
  /** The thread runs in no environment and works in this one. */
  linked: boolean;
}

interface Machine {
  name: string;
  icon: string;
}

/** bb's icon for a machine it knows nothing about, as its own rows draw it. */
const unknownMachineIcon = () => machineIconName({ kind: null, os: null });

/** The thread, read from its own project's thread list rather than the whole sidebar. */
function useProjectThread(threadId: string, projectId: string) {
  const sidebar = useSidebarThreads({ experimental_projectFilter: { projectId } });
  return {
    thread: sidebar.threads.find((candidate) => candidate.id === threadId) ?? null,
    loading: sidebar.status === "loading",
  };
}

type SidebarThread = NonNullable<ReturnType<typeof useProjectThread>["thread"]>;
type LinkedEnvironment = NonNullable<ReturnType<typeof useEnvironment>["environment"]>;

/** The environment a thread with none of its own works in, read first when it has several. */
function linkedEnvironmentId(thread: SidebarThread | null): string | null {
  if (!thread || thread.environment?.id) return null;
  return thread.experimental_workEnvironmentIds[0] ?? null;
}

/**
 * The thread's own checkout, else the linked one. Ready ones come first, so the
 * first is ready whenever any is; one bb cannot use right now still names its
 * machine but offers no terminal or scripts.
 */
function toCheckout(thread: SidebarThread | null, linked: LinkedEnvironment | null) {
  const own = thread?.environment;
  if (own?.id) {
    return { environmentId: own.id, path: own.path, isWorktree: own.isWorktree, linked: false };
  }
  if (!linked || linked.unavailableLabel !== null) return null;
  return {
    environmentId: linked.id,
    path: linked.path,
    isWorktree: linked.isWorktree,
    linked: true,
  };
}

/**
 * bb names the machine a thread runs or is scheduled on; a thread on the bb
 * server has none, so name the machine of the checkout it works in.
 */
function toMachine(thread: SidebarThread | null, linked: LinkedEnvironment | null): Machine | null {
  if (thread?.host) return { name: thread.host.name, icon: thread.host.experimental_icon };
  if (linked?.host) return { name: linked.host.name, icon: linked.host.icon };
  return null;
}

/** The thread, its checkout and its machine. */
function useThreadWorkspace(threadId: string, projectId: string) {
  const { thread, loading } = useProjectThread(threadId, projectId);
  const workId = linkedEnvironmentId(thread);
  // An empty id reads nothing.
  const work = useEnvironment(workId ?? "");
  const linked = workId === null ? null : work.environment;
  return {
    thread,
    checkout: toCheckout(thread, linked) satisfies Checkout | null,
    machine: toMachine(thread, linked),
    loading: loading || (workId !== null && work.status === "loading"),
  };
}

/** The project's name for the script editor, which the scoped thread list does not carry. */
function useProjectName(projectId: string): string | null {
  const sdk = useSdk();
  const project = useQuery({
    queryKey: ["kitchen-sink", "project-name", projectId],
    queryFn: () => sdk.projects.get({ projectId }),
    staleTime: 5 * 60_000,
    retry: false,
  });
  return project.data?.name ?? null;
}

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

function Workspace({ threadId, projectId }: CardProps) {
  const { thread, checkout, machine, loading } = useThreadWorkspace(threadId, projectId);
  const [lastRunId, setLastRunId] = useState(() => lastRunByThread.get(threadId) ?? null);
  const scriptsMenu = useRef<HTMLButtonElement>(null);
  const scriptsState = useProjectScripts(projectId, checkout !== null);
  if (!thread || (loading && machine === null)) {
    // Hold the machine row's place while bb's thread list, or the checkout a
    // harness thread works in, loads.
    return loading ? (
      <CardRow icon={unknownMachineIcon()} label={<LoadingLabel>Loading…</LoadingLabel>} />
    ) : null;
  }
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
              script,
              returnFocus: returnFocusFor(threadId, scriptsMenu),
            })
          }
        />
      ) : null}
      <ShareThreadRow thread={thread} />
    </>
  );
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
  return scripts.isSuccess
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
  const projectName = useProjectName(projectId);
  const rpc = useKitchenSinkRpc();
  const save = usePluginMutation("saveProjectScript", {
    onSuccess: (result) =>
      queryClient.setQueryData(queryKey("projectScripts", { projectId }), result),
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
      projectName={projectName}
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
 * A terminal pending to open, so a slow host is not asked twice; one that cannot
 * be shown is closed. A linked checkout is named, since bb refuses to guess
 * among several.
 */
function useThreadTerminal(threadId: string, checkout: Checkout | null) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [pending, setPending] = useState(false);
  const open = async (
    options: { title?: string; command?: string },
    failure: string,
  ): Promise<void> => {
    if (pending) return;
    setPending(true);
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
      if (await navigate.experimental_openTerminal({ terminalId: terminal.id })) return;
      // A script nobody can see should not keep running.
      await sdk.terminals.close({ terminalId: terminal.id, mode: "force" }).catch(() => undefined);
      toast.error("This view has no terminal panel.", {
        description: "Open the thread in the main window to use a terminal.",
      });
    } catch (error) {
      toast.error(failure, { description: errorMessage(error) });
    } finally {
      setPending(false);
    }
  };
  return { pending, open };
}

function MachineRow({
  machine,
  checkout,
  threadId,
}: {
  machine: Machine | null;
  checkout: Checkout | null;
  threadId: string;
}) {
  const terminal = useThreadTerminal(threadId, checkout);
  const name = machine?.name ?? "No machine";
  return (
    <CardRow
      icon={machine?.icon ?? unknownMachineIcon()}
      label={name}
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
  const { thread, checkout } = useThreadWorkspace(threadId, projectId);
  const [lastRunId, setLastRunId] = useState(() => lastRunByThread.get(threadId) ?? null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const scriptsState = useProjectScripts(projectId, checkout !== null);
  const terminal = useThreadTerminal(threadId, checkout);
  if (!thread || !checkout) return null;
  const openEditor = (script: ProjectScript | null) =>
    setEditorRequest({
      threadId,
      projectId,
      script,
      returnFocus: () =>
        menuRef.current ??
        (document.activeElement instanceof HTMLElement ? document.activeElement : null),
    });

  if (scriptsState.state === "loading") {
    return (
      <DetailRow icon="Play" label="Scripts">
        <Muted>Loading scripts…</Muted>
      </DetailRow>
    );
  }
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
      { title: script.name, command: script.command },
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
            <MenuLabel>Run</MenuLabel>
            {scripts.map((script) => (
              <MenuItem
                key={script.id}
                icon="Play"
                detail={script.command}
                disabled={terminal.pending}
                onSelect={() => run(script)}
              >
                {script.name}
              </MenuItem>
            ))}
            <MenuSeparator />
            {scripts.map((script) => (
              <MenuItem key={`edit-${script.id}`} icon="Edit" onSelect={() => openEditor(script)}>
                Edit {script.name}
              </MenuItem>
            ))}
            <MenuItem icon="Plus" onSelect={() => openEditor(null)}>
              Add project script
            </MenuItem>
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

function ShareThreadInfoRowContent({ threadId, projectId }: ExperimentalThreadInfoProps) {
  const { thread } = useProjectThread(threadId, projectId);
  const payload = useMemo(
    () => threadSharePayload({ href: thread?.href, title: thread?.displayTitle }),
    [thread?.href, thread?.displayTitle],
  );
  const onShare = useThreadShare(payload);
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

function ShareThreadRow({ thread }: { thread: PluginSidebarThread }) {
  const payload = useMemo(
    () => threadSharePayload({ href: thread.href, title: thread.displayTitle }),
    [thread.href, thread.displayTitle],
  );
  const onShare = useThreadShare(payload);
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
  if (state.state === "loading")
    return <CardRow icon="Play" label={<LoadingLabel>Loading scripts…</LoadingLabel>} />;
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
      { title: script.name, command: script.command },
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
          <MenuLabel>Run</MenuLabel>
          {scripts.map((script) => (
            <MenuItem
              key={script.id}
              icon="Play"
              detail={script.command}
              disabled={terminal.pending}
              onSelect={() => run(script)}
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
        </RowMenu>
      }
    />
  );
}

/** The scripts row's label, marked so focus can find the row's button after a delete. */
function ScriptsRowLabel({ threadId, children }: { threadId: string; children: ReactNode }) {
  return <span data-kitchen-sink-scripts-row={threadId}>{children}</span>;
}

/** A loading label that keeps its row's place but stays blank for a fast load. */
function LoadingLabel({ children }: { children: string }) {
  return (
    <span className="text-muted-foreground" aria-busy="true">
      <DelayedLoading>{children}</DelayedLoading>
    </span>
  );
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
