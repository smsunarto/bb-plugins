import { useMemo } from "react";
import { experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { gtdSidebarRpcContract } from "../lib/rpc-contract";

const NO_INPUT = {};
const NO_IDS: ReadonlySet<string> = new Set();

/**
 * Thread ids shelved on Automation with `bb gtd-sidebar shelve`. Until the
 * read lands, nothing is shelved there and the threads draw where their
 * activity puts them.
 */
export function useAutomationThreadIds(): ReadonlySet<string> {
  const { data } = useRpcQuery({
    contract: gtdSidebarRpcContract,
    method: "listAutomationThreads",
    input: NO_INPUT,
  });
  // Joined, so an unchanged list keeps the same Set identity and the tree
  // only rebuilds when the shelf's members change.
  const joined = data === undefined ? "" : [...data.threadIds].sort().join(",");
  return useMemo(() => (joined === "" ? NO_IDS : new Set(joined.split(","))), [joined]);
}
