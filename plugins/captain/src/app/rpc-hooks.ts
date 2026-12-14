/**
 * Thin Captain-contract wrappers around BB's RPC hooks so call sites don't
 * repeat `contract: captainContract`, plus a content-keyed id-set helper shared
 * by thread-menu actions.
 */
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
} from "@get-bb/plugin-sdk/app";
import { useMemo } from "react";
import { captainContract } from "../contract/rpc.ts";

type Contract = typeof captainContract;
type Method = keyof Contract & string;

export function useCaptainQuery<M extends Method>(
  method: M,
  input: Parameters<typeof useRpcQuery<Contract, M>>[0]["input"],
  enabled?: boolean,
) {
  return useRpcQuery({ contract: captainContract, method, input, enabled });
}

export function useCaptainKeyedQuery(method: "crewOf", keys: readonly string[], enabled?: boolean) {
  return useRpcKeyedQuery({ contract: captainContract, method, keys, enabled });
}

export function useCaptainMutation<M extends Method>(
  method: M,
  optimistic?: Parameters<typeof useRpcMutation<Contract, M>>[0]["optimistic"],
) {
  return useRpcMutation({ contract: captainContract, method, optimistic });
}

/** Content-keyed, so a refetch with the same ids keeps the set, and every row's item, stable. */
export function useIdSet(ids: readonly string[] | undefined): ReadonlySet<string> | null {
  const shape = ids?.join(",");
  return useMemo(
    () => (shape === undefined ? null : new Set(shape === "" ? [] : shape.split(","))),
    [shape],
  );
}

/** Format `N word` / `N words` for singular/plural UI labels. */
export const plural = (count: number, word: string): string =>
  `${count} ${word}${count === 1 ? "" : "s"}`;
