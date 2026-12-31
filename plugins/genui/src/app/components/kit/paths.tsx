// Paths in a report: shown from the checkout's root, and opened in it.
import { Icon } from "@bb-plugins/ui/icon";
import {
  experimental_useEnvironment as useEnvironment,
  experimental_useThread as useThread,
} from "@get-bb/plugin-sdk/app";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { displayPath, workspacePath } from "../../../core/components/project/test-results";
import {
  checkoutEnvironmentId,
  checkoutRoot,
  isSettingUp,
  type WorkingThread,
} from "../../../core/components/project/work-environment";
import { useUiRuntime } from "../../block/runtime";
import { IconButton } from "./iconButton";
import { Loading } from "./loading";

/** The checkout root as far as bb has said: undefined until it has. */
type KnownRoot = string | null | undefined;

/** Reports the checkout root of the environment `environmentId` while mounted, following bb's live environment state. */
function CheckoutRootProbe({
  thread,
  environmentId,
  onRoot,
}: {
  thread: WorkingThread;
  environmentId: string;
  onRoot(root: KnownRoot): void;
}) {
  const { environment, status } = useEnvironment(environmentId);
  const known = checkoutRoot(thread, environment);
  const root =
    known === null && (status === "loading" || isSettingUp(environment?.status))
      ? undefined
      : known;
  useEffect(() => onRoot(root), [onRoot, root]);
  return null;
}

/** Reports `threadId`'s checkout root while mounted: its environment ids from bb's thread state, then that environment's. */
function WorkspaceRootResolver({
  threadId,
  onRoot,
}: {
  threadId: string;
  onRoot(root: KnownRoot): void;
}) {
  const { thread, status } = useThread(threadId);
  const environmentId = thread === null ? null : checkoutEnvironmentId(thread);
  const loading = status === "loading";
  useEffect(() => {
    if (environmentId === null) onRoot(loading ? undefined : null);
  }, [environmentId, loading, onRoot]);
  return thread === null || environmentId === null ? null : (
    <CheckoutRootProbe
      key={environmentId}
      thread={thread}
      environmentId={environmentId}
      onRoot={onRoot}
    />
  );
}

/**
 * The thread's checkout path while `needed`; null where there is none, and
 * while `pending`: until bb has said, or set the checkout up. It is its own environment's, else for a bb harness thread its
 * first work environment's once ready, by the rule server/files/thread-files.ts reads files
 * and Fence.tsx opens them with (core/components/project/work-environment.ts). Render `resolver`
 * anywhere in the report: it is the only part that reads bb, follows the
 * thread and environment live (a worktree turning ready re-renders it), and
 * is null when no path needs a root, so such a report subscribes to nothing.
 */
export function useWorkspaceRoot(needed: boolean): {
  readonly root: string | null;
  readonly pending: boolean;
  readonly resolver: ReactNode;
} {
  const { threadId } = useUiRuntime();
  const [root, setRoot] = useState<KnownRoot>(undefined);
  if (!needed || threadId === null) return { root: null, pending: false, resolver: null };
  return {
    root: root ?? null,
    pending: root === undefined,
    resolver: <WorkspaceRootResolver key={threadId} threadId={threadId} onRoot={setRoot} />,
  };
}

/** How a report's paths read and open: the checkout root and the reported paths' common directory. */
export interface ReportPaths {
  readonly root: string | null;
  /** `root` isn't known yet, so neither is how a full path reads or whether it opens. */
  readonly pending: boolean;
  readonly common: string;
}

export const ReportPathsContext = createContext<ReportPaths>({
  root: null,
  pending: false,
  common: "",
});

/** Whether `path` waits for the checkout root; a relative one never does. */
export function waitsForRoot(path: string, { pending }: ReportPaths): boolean {
  return pending && /^(?:file:\/\/)?\//.test(path);
}

/** A path as shown: relative to the checkout, else without the report's common directory; whole while the checkout isn't known. */
export function shownPath(path: string, paths: ReportPaths): string {
  return displayPath(path, paths.root, waitsForRoot(path, paths) ? "" : paths.common);
}

export function useShownPath(): (path: string) => string {
  const paths = useContext(ReportPathsContext);
  return (path) => shownPath(path, paths);
}

/** `path` with `suffix` (its line) as shown, or a shimmer about its length until the checkout is known. */
export function ShownPath({ path, suffix = "" }: { path: string; suffix?: string }) {
  const paths = useContext(ReportPathsContext);
  if (!waitsForRoot(path, paths)) return `${shownPath(path, paths)}${suffix}`;
  const length = displayPath(path, null, paths.common).length + suffix.length;
  return (
    <Loading
      label={`Loading the path of ${path}`}
      className="inline-block h-[0.75em] max-w-full rounded-sm align-baseline"
      style={{ width: `${length}ch` }}
    />
  );
}

/** How `path` opens in BB: the path BB opens, and `open` at a line (a toast when it fails); null where BB can't open it. */
export function useFileOpener(
  path: string,
): { readonly target: string; open(line: number | null): Promise<void> } | null {
  const { openFile } = useUiRuntime();
  const { root } = useContext(ReportPathsContext);
  const target = workspacePath(path, root);
  if (openFile === null || target === null) return null;
  return {
    target,
    async open(line) {
      let opened = false;
      try {
        opened = await openFile(target, line ?? undefined);
      } catch {
        opened = false;
      }
      if (!opened) toast.error(`Couldn't open ${target}`);
    },
  };
}

/** An icon that opens `path` in BB at `line`, where BB can open it; nothing elsewhere. */
export function OpenFileButton({
  path,
  line,
  label,
}: {
  path: string;
  line: number | null;
  label?: string;
}) {
  const file = useFileOpener(path);
  const waits = waitsForRoot(path, useContext(ReportPathsContext));
  if (file === null) return waits ? <span aria-hidden className="size-6 shrink-0" /> : null;
  const where = line === null ? file.target : `${file.target}:${line}`;
  return (
    <IconButton
      label={
        label ?? (line === null ? `Open ${file.target}` : `Open ${file.target} at line ${line}`)
      }
      tooltip={`Open ${where}`}
      onClick={(event) => {
        event.stopPropagation();
        void file.open(line);
      }}
    >
      <Icon name="FileText" />
    </IconButton>
  );
}
