import type { z } from "zod";
import {
  stopDevServerInputSchema,
  stopDevServerOutputSchema,
  threadDevServersInputSchema,
  threadDevServersOutputSchema,
} from "../../shared/worktree-lifecycle.ts";
import type { KitchenSinkContext } from "../lib/context.ts";
import {
  listThreadDevServers,
  stopThreadDevServer,
  type DevServersHostClient,
} from "../lib/dev-servers.ts";

export const threadDevServersContract = {
  experimental_description:
    "List listening localhost dev server ports owned by processes in the thread's checkout or terminals.",
  input: threadDevServersInputSchema,
  output: threadDevServersOutputSchema,
};

export const stopDevServerContract = {
  experimental_description:
    "Stop a listening localhost dev server owned by a process in the thread's checkout or terminals.",
  input: stopDevServerInputSchema,
  output: stopDevServerOutputSchema,
};

export async function threadDevServers(
  { bb }: KitchenSinkContext,
  input: z.output<typeof threadDevServersContract.input>,
  hostClient?: DevServersHostClient | null,
): Promise<z.input<typeof threadDevServersContract.output>> {
  return listThreadDevServers(bb, input, hostClient);
}

export async function stopDevServer(
  { bb }: KitchenSinkContext,
  input: z.output<typeof stopDevServerContract.input>,
  hostClient?: DevServersHostClient | null,
): Promise<z.input<typeof stopDevServerContract.output>> {
  return stopThreadDevServer(bb, input, hostClient);
}
