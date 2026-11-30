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
function pendingDraftKey(hostId: string, path: RepoPath): string {
  return `dotfiles:unsaved:${hostId}:${path}`;
}

function readPendingDraft(hostId: string, path: RepoPath): string | null {
  try {
    return window.sessionStorage.getItem(pendingDraftKey(hostId, path));
  } catch {
    return null;
  }
}

function writePendingDraft(hostId: string, path: RepoPath, draft: string | null): void {
  try {
    if (draft === null) window.sessionStorage.removeItem(pendingDraftKey(hostId, path));
    else window.sessionStorage.setItem(pendingDraftKey(hostId, path), draft);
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
  const conflictRef = useRef(false);

  const [content, setContentState] = useState<string | null>(null);
  // `savedRef` answers async saves; this copy is what render compares against.
  const [saved, setSaved] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [restoredDraft, setRestoredDraft] = useState(false);

  useEffect(() => {
    const data = file.data;
    if (data === undefined) return;
    if (shaRef.current === null) {
      const pending = readPendingDraft(hostId, path);
      const draft = pending ?? data.content;
      draftRef.current = draft;
      savedRef.current = data.content;
      shaRef.current = data.sha256;
      const restored = pending !== null && pending !== data.content;
      if (pending !== null && !restored) writePendingDraft(hostId, path, null);
      setContentState(draft);
      setSaved(data.content);
      setRestoredDraft(restored);
      return;
    }
    if (data.sha256 === shaRef.current) return;
    if (draftRef.current === savedRef.current) {
      draftRef.current = data.content;
      savedRef.current = data.content;
      shaRef.current = data.sha256;
      setContentState(data.content);
      setSaved(data.content);
    } else {
      conflictRef.current = true;
      setConflict(true);
    }
  }, [file.data, hostId, path]);

  const save = useCallback(
    async (force = false): Promise<void> => {
      if (savingRef.current) return;
      if (conflictRef.current && !force) return;
      if (draftRef.current === null || shaRef.current === null) return;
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
          writePendingDraft(hostId, path, null);
          commitWritten(hostId, path, submitted, result);
          if (draftRef.current === submitted) return;
          unconditional = false;
        }
      } catch (error) {
        setSaveError(errorMessage(error));
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [client, hostId, path],
  );

  useEffect(() => {
    return () => {
      // An in-flight save keeps looping until it has written the latest draft.
      if (savingRef.current) return;
      const draft = draftRef.current;
      const sha = shaRef.current;
      if (draft === null || sha === null || draft === savedRef.current) return;
      // Kept until the save lands, so a failed one can be offered back on reopen.
      writePendingDraft(hostId, path, draft);
      const notSaved = (reason: string): void => {
        toast.error(`${path} was not saved: ${reason}`, {
          id: `dotfiles-unsaved:${hostId}:${path}`,
          description: "Reopen the file to get your changes back.",
        });
      };
      if (conflictRef.current) {
        notSaved("it changed on disk");
        return;
      }
      const flushOnUnmount = async (): Promise<void> => {
        const result = await client.call("saveFile", {
          hostId,
          path,
          content: draft,
          expectedSha256: sha,
        });
        if (result.outcome === "written") {
          writePendingDraft(hostId, path, null);
          commitWritten(hostId, path, draft, result);
        } else {
          notSaved("it changed on disk");
        }
      };
      void flushOnUnmount().catch((error: unknown) => notSaved(errorMessage(error)));
    };
  }, [client, hostId, path]);

  if (file.isError) {
    return {
      status: "error",
      message: errorMessage(file.error),
      retry: () => void file.refetch(),
    };
  }
  if (content === null) {
    return { status: "loading" };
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
      writePendingDraft(hostId, path, null);
      void file.refetch();
    },
    overwrite() {
      void save(true);
    },
  };
}
