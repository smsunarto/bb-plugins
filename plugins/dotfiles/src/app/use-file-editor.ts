import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { queryClient } from "./query.ts";
import { queryKey, useDotfilesRpc, useRpcQuery, type RPCOutput } from "./rpc.ts";
import type { RepoPath } from "./route.ts";
import { errorMessage, markRenderStale } from "./tasks.ts";

type ReadFileResult = RPCOutput<"readFile">;

export type FileEditor =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string; readonly retry: () => void }
  | ReadyFileEditor;

export interface ReadyFileEditor {
  readonly status: "ready";
  readonly content: string;
  readonly setContent: (next: string) => void;
  readonly headContent: string | null;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly conflict: boolean;
  readonly saveError: string | null;
  /** The draft came back from an earlier visit whose save failed or never finished. */
  readonly restoredDraft: boolean;
  /** The last read of the file failed, so what is shown may be older than the disk. */
  readonly refreshError: string | null;
  readonly refreshing: boolean;
  /** Read the file again, keeping any draft. */
  readonly refresh: () => void;
  readonly flush: () => void;
  readonly reload: () => void;
  readonly overwrite: () => void;
}

function commitWritten(
  hostId: string,
  path: RepoPath,
  content: string,
  result: { readonly sha256: string; readonly renderHint: boolean },
): void {
  if (result.renderHint) markRenderStale();
  const key = queryKey("readFile", { hostId, path });
  const cached = queryClient.getQueryData<ReadFileResult>(key);
  if (cached !== undefined) {
    queryClient.setQueryData<ReadFileResult>(key, {
      ...cached,
      content,
      sha256: result.sha256,
    });
  }
  void queryClient.invalidateQueries({ queryKey: queryKey("overview") });
}

/**
 * Drafts the editor could not save before it unmounted, per machine and path.
 * sessionStorage keeps them for this tab only, so a reopened file can offer the
 * draft back instead of losing it.
 */
type PendingDraft = { content: string; base: string | null; id: string };

function pendingDraftKey(hostId: string, path: RepoPath): string {
  return `dotfiles:unsaved:${hostId}:${path}`;
}

function readPendingDraft(hostId: string, path: RepoPath): PendingDraft | null {
  try {
    const key = pendingDraftKey(hostId, path);
    const value = window.sessionStorage.getItem(`v2:${key}`);
    if (value !== null) {
      const draft = JSON.parse(value) as Partial<PendingDraft>;
      if (typeof draft.content !== "string" || typeof draft.id !== "string") return null;
      return {
        content: draft.content,
        base: typeof draft.base === "string" ? draft.base : null,
        id: draft.id,
      };
    }
    // A legacy draft has no base revision. Offer it for explicit recovery.
    const legacy = window.sessionStorage.getItem(key);
    return legacy === null ? null : { content: legacy, base: null, id: "legacy" };
  } catch {
    return null;
  }
}

function writePendingDraft(hostId: string, path: RepoPath, draft: PendingDraft | null): void {
  try {
    const key = pendingDraftKey(hostId, path);
    if (draft === null) window.sessionStorage.removeItem(`v2:${key}`);
    else window.sessionStorage.setItem(`v2:${key}`, JSON.stringify(draft));
    window.sessionStorage.removeItem(key);
  } catch {
    // Without storage the toast below is the only record of an unsaved draft.
  }
}

/** Edit `path` in `hostId`'s checkout. Every read and save names that machine. */
export function useFileEditor(hostId: string, path: RepoPath): FileEditor {
  // staleTime Infinity: the draft, not the cache, is live while editing.
  const file = useRpcQuery("readFile", { hostId, path }, { staleTime: Number.POSITIVE_INFINITY });
  const client = useDotfilesRpc();

  const draftRef = useRef<string | null>(null);
  const savedRef = useRef<string | null>(null);
  const shaRef = useRef<string | null>(null);
  const savingRef = useRef(false);
  const backup = useRef<PendingDraft | null>(null);
  const left = useRef(false);
  const conflictRef = useRef(false);

  const [content, setContentState] = useState<string | null>(null);
  // `savedRef` answers async saves; this copy is what render compares against.
  const [saved, setSaved] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [restoredDraft, setRestoredDraft] = useState(false);

  const updateBackup = useCallback(
    (next: PendingDraft | null) => {
      if (!backup.current || readPendingDraft(hostId, path)?.id !== backup.current.id) return;
      writePendingDraft(hostId, path, next);
      backup.current = next;
    },
    [hostId, path],
  );

  useEffect(() => {
    const data = file.data;
    if (data === undefined) return;
    if (shaRef.current === null) {
      const pending = readPendingDraft(hostId, path);
      backup.current = pending;
      const draft = pending?.content ?? data.content;
      draftRef.current = draft;
      savedRef.current = data.content;
      shaRef.current = data.sha256;
      const restored = draft !== data.content;
      if (pending && !restored) updateBackup(null);
      // A fresh read after a page reload must not silently rebase the
      // unsaved text onto a revision written by someone else.
      conflictRef.current = restored && pending?.base !== data.sha256;
      setConflict(conflictRef.current);
      setContentState(draft);
      setSaved(data.content);
      setRestoredDraft(restored);
      return;
    }
    if (data.sha256 === shaRef.current) return;
    if (draftRef.current === savedRef.current || draftRef.current === data.content) {
      updateBackup(null);
      setRestoredDraft(false);
      conflictRef.current = false;
      setConflict(false);
      draftRef.current = data.content;
      savedRef.current = data.content;
      shaRef.current = data.sha256;
      setContentState(data.content);
      setSaved(data.content);
    } else {
      conflictRef.current = true;
      setConflict(true);
    }
  }, [file.data, hostId, path, updateBackup]);

  const reportFailure = useCallback(
    (reason: string) => {
      if (left.current)
        toast.error(`${path} was not saved: ${reason}`, {
          id: `dotfiles-unsaved:${hostId}:${path}`,
          description: "Reopen the file to get your changes back.",
        });
    },
    [hostId, path],
  );

  const save = useCallback(
    async (force = false): Promise<void> => {
      if (savingRef.current) return;
      if (conflictRef.current && !force) {
        reportFailure("it changed on disk");
        return;
      }
      if (draftRef.current === savedRef.current && !force) return;
      savingRef.current = true;
      setSaving(true);
      try {
        let unconditional = force;
        for (;;) {
          const submitted: string | null = draftRef.current;
          const expectedSha256: string | null = shaRef.current;
          if (submitted === null || expectedSha256 === null) return;
          const result: RPCOutput<"saveFile"> = await client.call("saveFile", {
            hostId,
            path,
            content: submitted,
            ...(unconditional ? {} : { expectedSha256 }),
          });
          if (result.outcome === "conflict") {
            void queryClient.invalidateQueries({
              queryKey: queryKey("readFile", { hostId, path }),
              refetchType: "none",
            });
            reportFailure("it changed on disk");
            conflictRef.current = true;
            setConflict(true);
            return;
          }
          savedRef.current = submitted;
          setSaved(submitted);
          shaRef.current = result.sha256;
          conflictRef.current = false;
          setConflict(false);
          setSaveError(null);
          setRestoredDraft(false);
          commitWritten(hostId, path, submitted, result);
          if (draftRef.current === submitted) {
            updateBackup(null);
            return;
          }
          // A later edit is now based on our own just-acknowledged revision.
          if (backup.current && draftRef.current !== null) {
            updateBackup({ ...backup.current, content: draftRef.current, base: result.sha256 });
          }
          unconditional = false;
        }
      } catch (error) {
        const message = errorMessage(error);
        reportFailure(message);
        setSaveError(message);
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [client, hostId, path, reportFailure, updateBackup],
  );

  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
      const draft = draftRef.current;
      if (draft === null) return;
      if (!savingRef.current && draft === savedRef.current) {
        updateBackup(null);
        return;
      }
      // Back up before testing for an active writer. That writer will flush
      // any later edit and clear the backup once it has caught up.
      backup.current = {
        id: crypto.getRandomValues(new Uint32Array(4)).join("-"),
        content: draft,
        base: conflictRef.current ? null : shaRef.current,
      };
      writePendingDraft(hostId, path, backup.current);
      void save();
    };
  }, [hostId, path, save, updateBackup]);

  if (content === null) {
    // A file read earlier stays open below, whatever happens to a later read of it.
    if (!file.isError || file.data !== undefined) return { status: "loading" };
    return {
      status: "error",
      message: errorMessage(file.error),
      retry: () => void file.refetch(),
    };
  }
  return {
    status: "ready",
    content,
    setContent(next) {
      draftRef.current = next;
      setContentState(next);
    },
    headContent: file.data?.headContent ?? null,
    dirty: content !== saved,
    saving,
    conflict,
    saveError,
    restoredDraft,
    refreshError: file.isError ? errorMessage(file.error) : null,
    refreshing: file.isFetching,
    refresh: () => void file.refetch(),
    flush() {
      void save();
    },
    reload() {
      const saved = savedRef.current;
      if (saved !== null) {
        draftRef.current = saved;
        setContentState(saved);
      }
      conflictRef.current = false;
      setConflict(false);
      setSaveError(null);
      setRestoredDraft(false);
      updateBackup(null);
      void file.refetch();
    },
    overwrite() {
      void save(true);
    },
  };
}
