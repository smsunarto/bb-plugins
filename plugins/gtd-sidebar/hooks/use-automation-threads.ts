import { useMemo } from "react";
import { useListRead } from "./use-list-gate";

const NO_IDS: ReadonlySet<string> = new Set();

/**
 * Thread ids shelved on Automation with `bb gtd-sidebar shelve`. The
 * list waits for the read, since it decides which shelf a thread is on.
 */
export function useAutomationThreadIds() {
  const { data, read } = useListRead("listAutomationThreads", "the Automation shelf");
  // Joined, so an unchanged list keeps the same Set identity and the tree
  // only rebuilds when the shelf's members change.
  const joined = data === undefined ? "" : [...data.threadIds].sort().join(",");
  const automationIds = useMemo(
    () => (joined === "" ? NO_IDS : new Set(joined.split(","))),
    [joined],
  );
  return { automationIds, read };
}
