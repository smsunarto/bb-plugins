// Ported from get-bb/bb `plugins/thread-list/app/rows/SidebarInlineRename.tsx`
// at desktop-v0.44.0 (MIT). Trimmed to threads: GTD renames nothing else in
// place, so the kinds, clear, and length limit bb uses for sections and
// machines are gone. The session lives in a Zustand store rather than React
// state, so a keystroke redraws the editor alone, not every memoized row in
// the list: each row selects only whether it is the one being renamed.
// The session is keyed by thread, not by the row that opened it: GTD moves a
// row between shelves while the list is live, and the remounted row picks
// the open editor and its draft back up instead of orphaning them.
import { flushSync } from "react-dom";
import {
  createContext,
  createRef,
  useCallback,
  useContext,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import { RenameEditor, renameError } from "./rename-editor";

export interface RenameSession {
  threadId: string;
  name: string;
  draft: string;
  pending: Promise<boolean> | null;
  error: string | null;
  cannotRetry: boolean;
}

type RenameThread = (threadId: string, title: string) => Promise<unknown>;

export interface RenameState {
  session: RenameSession | null;
  save(): Promise<boolean>;
  start(args: Pick<RenameSession, "threadId" | "name">): Promise<void>;
  cancel(): void;
  change(draft: string): void;
}

function createRenameStore(rename: RenameThread) {
  let startRequest = 0;
  return createStore<RenameState>()((set, get) => {
    const update = (session: RenameSession | null) => set({ session });

    const save = (): Promise<boolean> => {
      const current = get().session;
      if (!current) return Promise.resolve(false);
      if (current.pending) return current.pending;
      if (current.cannotRetry) return Promise.resolve(false);
      const value = current.draft.trim();
      if (!value) {
        update({ ...current, error: "Name cannot be empty." });
        return Promise.resolve(false);
      }
      if (value === current.name.trim()) {
        update(null);
        return Promise.resolve(true);
      }
      const pending = Promise.resolve()
        .then(() => rename(current.threadId, value))
        .then(
          () => {
            update(null);
            return true;
          },
          (error: unknown) => {
            // The draft survives a failed save, so a retry sends the same name.
            update({ ...current, pending: null, ...renameError(error) });
            return false;
          },
        );
      update({ ...current, pending, error: null });
      return pending;
    };

    return {
      session: null,
      save,
      async start(args) {
        const request = ++startRequest;
        const current = get().session;
        if (current?.threadId === args.threadId) return;
        // One editor at a time: the open one saves before another row opens,
        // and an invalid draft keeps it open.
        if (current && !(await save())) return;
        if (request !== startRequest) return;
        update({ ...args, draft: args.name, pending: null, error: null, cannotRetry: false });
      },
      cancel() {
        if (get().session?.pending) return;
        ++startRequest;
        update(null);
      },
      change(draft) {
        const session = get().session;
        if (session && !session.pending) {
          update({ ...session, draft, error: null, cannotRetry: false });
        }
      },
    };
  });
}

export type RenameStore = StoreApi<RenameState>;
/**
 * The session and the one editor input it can have. The input is shared so
 * the list's menu, which is not the row drawing the editor, can focus it.
 */
interface RenameScope {
  store: RenameStore;
  inputRef: RefObject<HTMLInputElement | null>;
}
const RenameContext = createContext<RenameScope | null>(null);

/**
 * One rename session for the whole list, saved through bb's silent `rename`.
 * The store is made once; the latest `rename` is read at save time.
 */
export function RenameProvider({
  renameThread,
  children,
}: {
  renameThread: RenameThread;
  children: ReactNode;
}) {
  const rename = useCommittedEvent(renameThread);
  const [scope] = useState<RenameScope>(() => ({
    store: createRenameStore(rename),
    inputRef: createRef<HTMLInputElement>(),
  }));
  return <RenameContext.Provider value={scope}>{children}</RenameContext.Provider>;
}

/**
 * Rename one thread in place. A row redraws only when its own editor opens or
 * closes.
 *
 * On desktop, `startEditingFromMenu` waits for the menu to hand focus back
 * (`onCloseAutoFocus`) before it opens the editor, or the returning focus
 * would blur, and so save, the editor the moment it appears. Touch menus
 * close and focus synchronously to preserve keyboard activation from the tap.
 */
export function useThreadRename(threadId: string, name: string) {
  const scope = useContext(RenameContext);
  if (scope === null) throw new Error("useThreadRename needs a RenameProvider");
  const { store, inputRef } = scope;
  const compact = useIsCompactViewport();
  const pendingMenuRename = useRef<(() => void) | null>(null);
  const isEditing = useStore(store, (state) => state.session?.threadId === threadId);
  const startEditing = useCallback(() => {
    void store.getState().start({ threadId, name });
  }, [name, store, threadId]);

  return {
    editor: isEditing ? <RenameEditor store={store} inputRef={inputRef} /> : null,
    isEditing,
    startEditing,
    /** For the row's link: a double-click renames, except on touch screens. */
    onDoubleClick:
      isEditing || compact
        ? undefined
        : (event: MouseEvent) => {
            event.preventDefault();
            startEditing();
          },
    startEditingFromMenu: (closeMenu?: () => void) => {
      if (compact && closeMenu) {
        // Keep focus in the tap event so iOS can open its software keyboard.
        // The menu's later close-focus event must not return to its trigger.
        pendingMenuRename.current = () => inputRef.current?.focus({ preventScroll: true });
        flushSync(() => {
          closeMenu();
          startEditing();
        });
        inputRef.current?.focus({ preventScroll: true });
        inputRef.current?.select();
      } else {
        pendingMenuRename.current = startEditing;
      }
    },
    onCloseAutoFocus: (event: Event) => {
      const begin = pendingMenuRename.current;
      if (begin) {
        pendingMenuRename.current = null;
        event.preventDefault();
        begin();
      }
    },
  };
}

export type ThreadRename = ReturnType<typeof useThreadRename>;
