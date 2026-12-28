import { experimental_useRpcKeyedQuery as useRpcKeyedQuery } from "@get-bb/plugin-sdk/app";
import { useMemo } from "react";
import { advisorContract } from "../shared/contract.ts";

/** A thread's advisor: null when it has none, undefined until it is read. */
export function useAdvisor(threadId: string) {
  const keys = useMemo(() => [threadId], [threadId]);
  const { data, error } = useRpcKeyedQuery({ contract: advisorContract, method: "advisors", keys });
  return { advisor: data?.[threadId], error };
}
