import { useMemo } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
  type ExperimentalRpcOptimisticCache,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { gtdSidebarRpcContract, type ThreadGroupRecord } from "../lib/rpc-contract";
import { normalizeGroupIcon } from "../lib/thread-groups";
import { useCommittedEvent } from "./use-committed-event";
import { useListRead, type ListRead } from "./use-list-gate";

const EMPTY_INPUT = {};
const NO_GROUPS: readonly ThreadGroupRecord[] = [];
type Cache = ExperimentalRpcOptimisticCache<typeof gtdSidebarRpcContract>;

export interface ThreadGroupsApi {
  enabled: boolean;
  read: ListRead;
  groups: readonly ThreadGroupRecord[];
  groupForThread(threadId: string): ThreadGroupRecord | undefined;
  createGroup(input: { name: string; icon?: string; threadIds?: string[] }): Promise<void>;
  updateGroup(input: {
    groupId: string;
    name?: string;
    icon?: string;
    collapsed?: boolean;
  }): Promise<void>;
  /** The edit dialog's save. Rejects when it fails, so the dialog stays open. */
  editGroup(input: { groupId: string; name: string; icon: string }): Promise<void>;
  deleteGroup(groupId: string): Promise<void>;
  addThreadsToGroup(groupId: string, threadIds: readonly string[]): Promise<void>;
  removeThreadsFromGroup(threadIds: readonly string[]): Promise<void>;
}

const patchGroups = (cache: Cache, fn: (groups: ThreadGroupRecord[]) => ThreadGroupRecord[]) =>
  cache.update("listGroups", EMPTY_INPUT, (cur) => ({ groups: fn(cur.groups) }));

async function runOrToast(work: Promise<unknown>, fallback: string, rethrow = false) {
  try {
    await work;
  } catch (error: unknown) {
    toast.error(error instanceof Error ? error.message : fallback);
    if (rethrow) throw error;
  }
}

export function useThreadGroups(enabled: boolean): ThreadGroupsApi {
  const { data, read } = useListRead("listGroups", "groups", enabled);
  const groups = enabled ? (data?.groups ?? NO_GROUPS) : NO_GROUPS;

  const groupByThreadId = useMemo(() => {
    const map = new Map<string, ThreadGroupRecord>();
    for (const group of groups) {
      for (const id of group.threadIds) map.set(id, group);
    }
    return map;
  }, [groups]);

  const createMut = useRpcMutation({ contract: gtdSidebarRpcContract, method: "createGroup" });
  const updateMut = useRpcMutation({
    contract: gtdSidebarRpcContract,
    method: "updateGroup",
    optimistic: (input, cache) =>
      patchGroups(cache, (list) =>
        list.map((g) =>
          g.id !== input.groupId
            ? g
            : {
                ...g,
                ...(input.name !== undefined ? { name: input.name } : {}),
                ...(input.icon !== undefined ? { icon: normalizeGroupIcon(input.icon) } : {}),
                ...(input.collapsed !== undefined ? { collapsed: input.collapsed } : {}),
              },
        ),
      ),
  });
  const deleteMut = useRpcMutation({
    contract: gtdSidebarRpcContract,
    method: "deleteGroup",
    optimistic: (input, cache) =>
      patchGroups(cache, (list) => list.filter((g) => g.id !== input.groupId)),
  });
  const addMut = useRpcMutation({
    contract: gtdSidebarRpcContract,
    method: "addThreadsToGroup",
    optimistic: (input, cache) => {
      const moving = new Set(input.threadIds);
      patchGroups(cache, (list) =>
        list.map((g) => {
          const stripped = g.threadIds.filter((id) => !moving.has(id));
          return {
            ...g,
            threadIds: g.id === input.groupId ? [...stripped, ...input.threadIds] : stripped,
          };
        }),
      );
    },
  });
  const removeMut = useRpcMutation({
    contract: gtdSidebarRpcContract,
    method: "removeThreadsFromGroup",
    optimistic: (input, cache) => {
      const removing = new Set(input.threadIds);
      patchGroups(cache, (list) =>
        list.map((g) => ({ ...g, threadIds: g.threadIds.filter((id) => !removing.has(id)) })),
      );
    },
  });

  const createGroup = useCommittedEvent(
    (input: { name: string; icon?: string; threadIds?: string[] }) =>
      runOrToast(createMut.mutate(input), "Couldn’t create group.", true),
  );
  const updateGroup = useCommittedEvent(
    (input: { groupId: string; name?: string; icon?: string; collapsed?: boolean }) =>
      runOrToast(updateMut.mutate(input), "Couldn’t update group."),
  );
  const editGroup = useCommittedEvent((input: { groupId: string; name: string; icon: string }) =>
    runOrToast(updateMut.mutate(input), "Couldn’t update group.", true),
  );
  const deleteGroup = useCommittedEvent((groupId: string) =>
    runOrToast(deleteMut.mutate({ groupId }), "Couldn’t ungroup threads."),
  );
  const addThreadsToGroup = useCommittedEvent((groupId: string, threadIds: readonly string[]) =>
    threadIds.length === 0
      ? Promise.resolve()
      : runOrToast(addMut.mutate({ groupId, threadIds: [...threadIds] }), "Couldn’t add to group."),
  );
  const removeThreadsFromGroup = useCommittedEvent((threadIds: readonly string[]) =>
    threadIds.length === 0
      ? Promise.resolve()
      : runOrToast(removeMut.mutate({ threadIds: [...threadIds] }), "Couldn’t remove from group."),
  );

  return useMemo<ThreadGroupsApi>(
    () => ({
      enabled,
      read,
      groups,
      groupForThread: (threadId) => groupByThreadId.get(threadId),
      createGroup,
      updateGroup,
      editGroup,
      deleteGroup,
      addThreadsToGroup,
      removeThreadsFromGroup,
    }),
    [
      enabled,
      read,
      groups,
      groupByThreadId,
      createGroup,
      updateGroup,
      editGroup,
      deleteGroup,
      addThreadsToGroup,
      removeThreadsFromGroup,
    ],
  );
}
