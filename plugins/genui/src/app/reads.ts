// The app's reads of its own plugin, through the cache bb shares between every
// copy of a block: one that scrolls back or opens in another pane shows the
// last answer at once.
import {
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  type PluginRpcResult,
  type StandardSchemaV1InferInput,
} from "@get-bb/plugin-sdk/app";
import { useEffect, useState } from "react";
import { clientContract } from "../contract/client";

type Contract = typeof clientContract;
export type Method = keyof Contract & string;
export type Input<M extends Method> = StandardSchemaV1InferInput<Contract[M]["input"]>;
export type Answer<M extends Method> = PluginRpcResult<Contract[M]>;

const pluginId = "genui";

/** A read that is current: asked again when shown after a while, when its tags change and when bb reconnects. */
export function useRead<M extends Method>(method: M, input: Input<M>, enabled = true) {
  return useRpcQuery({ pluginId, contract: clientContract, method, input, enabled });
}

/** Sends an update; it rejects when bb refuses it or doesn't answer. */
export function useWrite<M extends Method>(method: M): (input: Input<M>) => Promise<Answer<M>> {
  const { mutate } = useRpcMutation({ pluginId, contract: clientContract, method });
  // The hook types an input that may be null as a missing argument.
  return mutate as unknown as (input: Input<M>) => Promise<Answer<M>>;
}

/**
 * A read whose answer never changes: once in, no copy of the block asks again.
 * `final` tells an answer that is a failure, which a later copy asks for again.
 */
export function useFixedRead<M extends Method>(
  method: M,
  input: Input<M>,
  {
    enabled = true,
    final = () => true,
  }: { enabled?: boolean; final?: (answer: Answer<M>) => boolean } = {},
) {
  const [asking, setAsking] = useState(false);
  const read = useRead(method, input, enabled && asking);
  const wanted = read.data === undefined || !final(read.data);
  // Set while rendering: a missing answer is asked for in this very render, a cached one never.
  if (wanted !== asking) setAsking(wanted);
  return read;
}

/** The last good answer of recent reads. A failure arrives as an answer too, and takes its place in bb's cache. */
const LAST_GOOD = new Map<string, unknown>();
const MAX_LAST_GOOD = 50;

/** The newest answer of the read `key`, or the last `good` one once a later one isn't, also in a block that comes back. */
export function useLastGood<T>(
  key: string,
  answer: T | undefined,
  good: (answer: T) => boolean,
): T | undefined {
  const isGood = answer !== undefined && good(answer);
  useEffect(() => {
    if (!isGood) return;
    LAST_GOOD.delete(key);
    LAST_GOOD.set(key, answer);
    if (LAST_GOOD.size > MAX_LAST_GOOD) LAST_GOOD.delete(LAST_GOOD.keys().next().value!);
  }, [key, isGood, answer]);
  return answer === undefined || isGood
    ? answer
    : ((LAST_GOOD.get(key) as T | undefined) ?? answer);
}
