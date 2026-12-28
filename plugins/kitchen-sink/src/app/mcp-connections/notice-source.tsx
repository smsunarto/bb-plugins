/**
 * What the closed MCP connections heading warns about, for `fold.ts` to write
 * there. bb learns which connections fail by testing each one, but says so only
 * on rows it does not draw while the section is closed, so this asks the same
 * questions of bb's MCP plugin. A connection's health is the same in every
 * thread: a working one is asked again after ten minutes, a failing one whenever
 * a card opens, its section closes, or the window regains focus.
 */
import { experimental_useExperiment as useExperiment, useSdk } from "@get-bb/plugin-sdk/app";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { CLOSED_EVENT, GATEWAY_PLUGIN_ID, NOTICE_ATTRIBUTE } from "./fold.ts";

const accessSchema = z.object({
  connections: z.array(z.object({ id: z.string(), name: z.string(), on: z.boolean() })),
});
const probeSchema = z.object({ ok: z.boolean(), reason: z.string().optional() });

type Connection = z.infer<typeof accessSchema>["connections"][number];
type Probe = z.infer<typeof probeSchema>;

const HEALTHY_FOR_MS = 10 * 60_000;

interface Notice {
  text: string;
  title: string;
}

/** The heading's words and their tooltip, in the words bb's own rows use; null when all is well. */
export function noticeFor(
  connections: readonly Connection[],
  probeOf: (id: string) => Probe | undefined,
): Notice | null {
  const failing = connections.flatMap(({ id, name }) => {
    const probe = probeOf(id);
    if (probe === undefined || probe.ok) return [];
    return [{ name, signIn: probe.reason === "needs_sign_in" }];
  });
  if (failing.length === 0) return null;
  const signIns = failing.filter(({ signIn }) => signIn).length;
  const title = failing
    .map(({ name, signIn }) => `${name}: ${signIn ? "Needs sign-in" : "Can't reach"}`)
    .join("\n");
  const count = failing.length;
  if (signIns === count)
    return { text: count === 1 ? "Needs sign-in" : `${count} need sign-in`, title };
  if (signIns === 0) return { text: count === 1 ? "Can't reach" : `${count} unreachable`, title };
  return { text: `${count} need attention`, title };
}

/** One connection's last answer; asked again once it is stale. */
const probeKey = (id: string) => ["mcp-probe", id];

export function McpNoticeSource({ threadId }: { threadId: string }) {
  const enabled = useExperiment("mcpGateway");
  const sdk = useSdk();
  const client = useQueryClient();
  const element = useRef<HTMLSpanElement>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  // The SDK handle may be new on every render, which must not ask everything again.
  const latestSdk = useRef(sdk);
  useEffect(() => {
    latestSdk.current = sdk;
  });

  useEffect(() => {
    const source = element.current;
    if (!enabled || source === null) return;
    const ask = <T,>(method: string, input: Record<string, string>, outputSchema: z.ZodType<T>) =>
      latestSdk.current.plugins.callRpc({
        pluginId: GATEWAY_PLUGIN_ID,
        method,
        input,
        outputSchema,
      });
    let latest = 0;
    const check = async () => {
      const run = ++latest;
      const { connections } = await ask("access.thread", { threadId }, accessSchema);
      const on = connections.filter((connection) => connection.on);
      const show = () => {
        if (run === latest)
          setNotice(noticeFor(on, (id) => client.getQueryData<Probe>(probeKey(id))));
      };
      show();
      // Each answer shows as it arrives, so a server that hangs holds up no other.
      for (const { id } of on)
        void client
          .fetchQuery({
            queryKey: probeKey(id),
            queryFn: () => ask("connections.test", { connection: id }, probeSchema),
            staleTime: ({ state }) => (state.data?.ok ? HEALTHY_FOR_MS : 0),
            gcTime: HEALTHY_FOR_MS,
            retry: false,
          })
          .then(show, () => {});
    };
    // Without an answer the last notice stands; bb's own rows still say what is wrong.
    const recheck = () => void check().catch(() => {});
    recheck();
    source.addEventListener(CLOSED_EVENT, recheck);
    window.addEventListener("focus", recheck);
    return () => {
      latest = 0;
      source.removeEventListener(CLOSED_EVENT, recheck);
      window.removeEventListener("focus", recheck);
    };
  }, [client, enabled, threadId]);

  return (
    <span
      ref={element}
      hidden
      {...{ [NOTICE_ATTRIBUTE]: notice?.text ?? "" }}
      title={notice?.title}
    />
  );
}
