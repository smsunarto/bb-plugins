import { useMemo, useRef, useState } from "react";
import { experimental_useRpcMutation as useRpcMutation } from "@get-bb/plugin-sdk/app";
import { gtdSidebarRpcContract } from "../lib/rpc-contract";
import { useCommittedEvent } from "./use-committed-event";
import { useListRead, type ListRead } from "./use-list-gate";

const NO_FAMILIES: readonly string[] = [];

/** A fold this window asked for that its fold read may not show. */
interface FoldIntent {
  collapsed: boolean;
  /** Unanswered: it holds over every read. */
  pending: boolean;
}
const NO_INTENTS: ReadonlyMap<string, FoldIntent> = new Map();

export interface CollapsedThreadsApi {
  /** The read of open families, which the first list waits for. */
  read: ListRead;
  /** Thread ids whose children are folded away. */
  collapsedThreads: ReadonlySet<string>;
  /**
   * Families this window folded or opened whose fold is still held over the
   * reads. A fold animates only for these; one a read brings in, such as
   * saved folds loading, lands at once.
   */
  foldingThreads: ReadonlySet<string>;
  toggleThread(threadId: string): void;
}

/**
 * The backend's family folds as the inbox's fold state. Families start
 * folded; the backend keeps the ones the user opened in its `expandedThreads`
 * preference, so a fold survives a reload and follows every window. The read
 * lists them all, so it needs no roster and runs beside it.
 *
 * A toggle folds on the click and holds here. While its write is out the fold
 * holds over every read. Once answered, saved or not (backend unreachable),
 * it holds until the read shows it or a newer read lands; that read also
 * carries any newer fold another window made.
 */
export function useCollapsedThreads(
  familyIds: readonly string[] = NO_FAMILIES,
): CollapsedThreadsApi {
  const { data, live, error, isFetching, read } = useListRead(
    "listExpandedThreads",
    "open threads",
  );

  const [intents, setIntents] = useState(NO_INTENTS);
  // A read landed when its answer changed (nothing predicts on it), or, since
  // an unchanged one keeps the old data, when a fetch finished cleanly or a
  // success cleared a failed refresh. This browser's copy is no answer. The
  // error is a new object each render, so only whether there is one is compared.
  const failed = Boolean(error);
  const [checked, setChecked] = useState({ live, failed, isFetching });
  if (live !== checked.live || failed !== checked.failed || isFetching !== checked.isFetching) {
    setChecked({ live, failed, isFetching });
    const landed =
      live !== undefined &&
      !failed &&
      (live !== checked.live || (checked.isFetching && !isFetching) || checked.failed);
    const held = new Map(
      [...intents].filter(
        ([id, intent]) =>
          intent.pending || (!landed && data?.threadIds.includes(id) !== !intent.collapsed),
      ),
    );
    if (held.size !== intents.size) setIntents(held);
  }

  const collapsedThreads = useMemo(() => {
    const open = new Set(data?.threadIds);
    for (const [id, { collapsed }] of intents) {
      if (collapsed) open.delete(id);
      else open.add(id);
    }
    return new Set(familyIds.filter((id) => !open.has(id)));
  }, [data, familyIds, intents]);

  const { mutate } = useRpcMutation({
    contract: gtdSidebarRpcContract,
    method: "setThreadCollapsed",
  });
  // Each family's newest toggle; an older write's answer leaves it alone.
  const lastWrite = useRef(0);
  const newest = useRef(new Map<string, number>());
  const toggleThread = useCommittedEvent((threadId: string) => {
    const collapsed = !collapsedThreads.has(threadId);
    const write = ++lastWrite.current;
    newest.current.set(threadId, write);
    const answered = () => {
      setIntents((current) =>
        newest.current.get(threadId) === write
          ? new Map(current).set(threadId, { collapsed, pending: false })
          : current,
      );
      return undefined;
    };
    setIntents((current) => new Map(current).set(threadId, { collapsed, pending: true }));
    mutate({ threadId, collapsed }).then(answered, answered);
  });
  const foldingThreads = useMemo(() => new Set(intents.keys()), [intents]);
  return { read, collapsedThreads, foldingThreads, toggleThread };
}
