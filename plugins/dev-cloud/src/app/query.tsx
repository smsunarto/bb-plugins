import { QueryClient, QueryClientProvider, useMutation, useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { DevCloudContract, View } from "../shared/contract.ts";

/** One copy of the state, for the footer icon and its panel. */
export const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1 } } });
/** Around each of the two: it also asks again when the window comes back into view. */
export const Queries = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const STATE = ["state"];
/** On its way, or not connected for what is mostly a moment: the next step is seconds off. */
const MOVING_MS = 3_000;
const AWAY_MS = 10_000;
const RESTING_MS = 60_000;
const TIMEOUT_MS = 20_000;
const RESTING: ReadonlySet<View["state"] | undefined> = new Set(["asleep", "awake"]);

/** bb draws a footer icon outside any plugin, where `useRpc` fails, so this posts what it posts. */
async function call(method: keyof DevCloudContract, signal?: AbortSignal): Promise<View> {
  const timeout = AbortSignal.timeout(method === "check" ? 2 * TIMEOUT_MS : TIMEOUT_MS);
  const response = await fetch(`/api/v1/plugins/dev-cloud/rpc/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "null",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  // Whatever stands in front of bb answers with a page of its own when bb is away.
  const answer: { result?: View; error?: { message?: string } } | null = await response
    .json()
    .catch(() => null);
  if (!answer?.result) throw new Error(answer?.error?.message ?? "bb didn’t answer");
  return answer.result;
}

/** Asks only while something that shows it is on screen, in a visible window. */
export const useDevCloud = () =>
  useQuery({
    queryKey: STATE,
    queryFn: ({ signal }) => call("state", signal),
    staleTime: MOVING_MS,
    refetchInterval: ({ state: { data, error } }) =>
      error ? AWAY_MS : RESTING.has(data?.state) ? RESTING_MS : MOVING_MS,
  });

/** Presses a button. What it leads to shows at once, until bb says what came of it. */
export const useAction = (method: "check" | "wake") =>
  useMutation({
    mutationFn: () => call(method),
    onMutate: async () => {
      // An answer from before the press would undo what shows.
      await queryClient.cancelQueries({ queryKey: STATE });
      const state = method === "wake" ? "waking" : "checking";
      queryClient.setQueryData<View>(STATE, (view) => view && { ...view, state, problem: null });
    },
    onSuccess: (view) => void queryClient.setQueryData(STATE, view),
    onError: () => queryClient.invalidateQueries({ queryKey: STATE }),
  });
