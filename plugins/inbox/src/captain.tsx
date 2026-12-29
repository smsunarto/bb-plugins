import { CompactButton as Button } from "@bb-plugins/ui/button";
import { Kbd } from "@bb-plugins/ui/kbd";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Textarea } from "@bb-plugins/ui/textarea";
import type { StandardSchemaV1 } from "@get-bb/plugin-sdk";
import {
  experimental_useRpcQuery as useRead,
  experimental_useRpcMutation as useWrite,
  useSdk,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { limit } from "./queue";
import {
  useQueries,
  useQuery,
  queryOptions,
  skipToken,
  type QueryClient,
} from "@tanstack/react-query";
import { useEffect, useState, useMemo, useRef } from "react";
import type { AskItem as Ask, TaskSession, ShipReviewResult } from "./captain-contract";
import type { contract as inbox } from "./server";
import type { Row } from "./model";

// Captain validates both sides of these RPCs. As in GenUI's Source Control
// adapter, keep the browser mirror type-only and supply the SDK's tags here.
function wire<T>(): StandardSchemaV1<T, T> {
  return {
    "~standard": { version: 1, vendor: "inbox", validate: (value) => ({ value: value as T }) },
  };
}
const input = wire<{ captainId: string }>();
const tags = ({ captainId }: { captainId: string }) => ["asks:" + captainId];
const contract = {
  captains: {
    input: wire<Record<string, never>>(),
    output: wire<{ ids: string[] }>(),
    tags: () => ["captains"],
  },
  asks: { input, output: wire<{ items: (Ask | { kind: "health" })[] }>(), tags },
  crew: {
    input,
    output: wire<{ sessions?: TaskSession[] }>(),
    tags: ({ captainId }: { captainId: string }) => ["crew:" + captainId],
  },
  shipReview: {
    input: wire<{ captainId: string; askId: string }>(),
    output: wire<ShipReviewResult>(),
    tags,
  },
  resolveAsk: {
    input: wire<{ askId: string; answer: string; feedback?: string }>(),
    output: wire<{ state: "answered" | "undelivered"; warnings: string[] }>(),
  },
  dismiss: {
    input: wire<{ captainId: string; key: string }>(),
    output: wire<{ dismissedAt: number }>(),
  },
};
const captain = { contract, pluginId: "captain" };
const availability = ["Captain availability"];
function useCaptains(client: QueryClient) {
  const sdk = useSdk();
  const running = useQuery(
    {
      queryKey: availability,
      queryFn: async ({ signal }) => {
        const { plugins } = await sdk.plugins.list({ signal });
        const status = plugins.find((p) => p.id === "captain" && p.enabled)?.status;
        // Null is not known yet. A Captain that restarts stays as it was meanwhile.
        if (status === "starting") return client.getQueryData<boolean>(availability) || null;
        return status === "running" || status === "degraded";
      },
    },
    client,
  );
  useEffect(() => {
    const refresh = () => void client.invalidateQueries({ queryKey: availability });
    const system = sdk.subscribe({
      event: "system:changed",
      callback: (e) => {
        if (e.changes.includes("plugins-changed")) refresh();
      },
    });
    const connection = sdk.subscribe({
      event: "realtime:connection",
      callback: (e) => {
        if (e.state === "connected" && e.reconnected) refresh();
      },
    });
    return () => {
      system();
      connection();
    };
  }, [client, sdk]);
  const roster = useRead({ ...captain, method: "captains", input: {}, enabled: !!running.data });
  return {
    ids: running.data ? (roster.data?.ids ?? emptyIds) : emptyIds,
    roster,
    running,
  };
}

/** `asks` is unset while a read that failed runs again. */
type Feed = { asks?: Ask[]; retry?: () => Promise<void> };
const feedKey = (id: string) => ["Captain feed", id];
// Each SDK tag subscription has a stable component identity. Publish the
// latest snapshot once to Inbox's shared cache for all panes and the badge.
function AskFeed({ id, client }: { id: string; client: QueryClient }) {
  const { data, error, refetch } = useRead({
    ...captain,
    method: "asks",
    input: { captainId: id },
  });
  const latest = useRef(refetch);
  useEffect(() => {
    latest.current = refetch;
  }, [refetch]);
  const retry = useMemo(() => (error ? () => latest.current() : undefined), [error]);
  useEffect(() => {
    if (!data && !retry) {
      client.setQueryData<Feed>(feedKey(id), (feed) => feed?.retry && {});
      return;
    }
    const asks = data?.items.filter(openAsk) ?? [];
    client.setQueryData<Feed>(feedKey(id), { asks, retry });
    if (!retry) {
      const queryKey = ["Captain", id];
      void client.cancelQueries({ queryKey });
      client.setQueryData(
        queryKey,
        asks.map((a) => a.id),
      );
    }
  }, [client, data, id, retry]);
  return null;
}
function combineFeeds(results: readonly { data: Feed | undefined }[]) {
  return results.map((r) => r.data);
}
const load = limit(4);
const emptyIds: string[] = [];

function openAsk(a: Ask | { kind: "health" }): a is Ask {
  return a.kind === "ask" && a.answer === null;
}
export function useCaptainSource(
  client: QueryClient,
  threads: readonly { id: string; displayTitle: string }[],
  listing: boolean,
  pane: boolean,
) {
  const { ids, roster, running } = useCaptains(client);
  const feeds = useQueries(
    {
      queries: pane
        ? ids.map((id) =>
            queryOptions<Feed>({ queryKey: feedKey(id), queryFn: skipToken, gcTime: 0 }),
          )
        : [],
      combine: combineFeeds,
    },
    client,
  );
  // Keep settled subscriptions mounted for tag updates. Each first response
  // (including an error) frees a slot without waiting on the other Captains.
  const cold = new Set(ids.filter((_, i) => !feeds[i]?.asks).slice(0, 4));
  const subscriptions =
    pane &&
    ids.map((id, i) => (feeds[i] || cold.has(id)) && <AskFeed key={id} id={id} client={client} />);
  const failed = feeds.filter((f) => f?.retry);
  const loading =
    (running.data ?? null) === null
      ? !running.isError
      : (!!running.data && !roster.data && !roster.error) || (pane && cold.size > 0);
  const error = running.isError || (!!running.data && (!!roster.error || failed.length > 0));
  const status = {
    isPending: loading,
    isSuccess: !loading && !error,
    isError: error,
    refetch: () =>
      Promise.all([
        running.isError && running.refetch(),
        roster.error && roster.refetch(),
        ...failed.map((feed) => feed?.retry?.()),
      ]),
  };
  const asks = useMemo(() => {
    const titles = new Map(threads.map((t) => [t.id, t.displayTitle]));
    return ids.flatMap(
      (target, index) =>
        feeds[index]?.asks?.map((ask) => ({
          id: target + ":" + ask.id,
          target,
          ask,
          place: titles.get(target) ?? (listing ? undefined : ""),
          sender: "Captain",
          title: ask.text,
          body: ask.detail,
          time: ask.since,
        })) ?? [],
    );
  }, [threads, listing, ids, feeds]);
  return { subscriptions, asks, status, ids };
}
function ShipPreview({ ask, captainId }: { ask: Ask; captainId: string }) {
  const review = useRead({ ...captain, method: "shipReview", input: { captainId, askId: ask.id } });
  const s = review.data?.summary ?? ask.ship;
  const warning = review.error?.message ?? review.data?.unavailableReason ?? s?.unavailableReason;
  if (!s)
    return review.data || review.error ? (
      <p className="wrap-anywhere">
        Preview unavailable · {ask.head}{" "}
        {review.error && (
          <Button variant="ghost" onClick={() => void review.refetch()}>
            Retry
          </Button>
        )}
      </p>
    ) : (
      // As tall as the box below: its title, three lines of text, gaps, padding and border.
      <Skeleton className="h-[calc(3lh+94px)]" />
    );
  const label = s.pr ? "#" + s.pr.number + " " + s.pr.title : "Direct to " + s.targetBranch;
  const c = s.checks;
  const totals = `${c.passed} passed · ${c.pending} pending · ${c.failed} failed`;
  return (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border p-3 wrap-anywhere">
      {s.pr ? (
        <a
          className="flex min-h-11 items-center font-medium hover:underline"
          title={label}
          href={s.pr.url.startsWith("https://") ? s.pr.url : undefined}
          target="_blank"
          rel="noreferrer"
        >
          <span className="truncate">{label}</span>
        </a>
      ) : (
        <p className="flex min-h-11 items-center" title={label}>
          <span className="truncate">{label}</span>
        </p>
      )}
      <code className="truncate text-muted-foreground" title={s.head}>
        {s.head}
      </code>
      <span className="truncate" title={c.status}>
        Checks · {c.status}
        {s.checksStale ? " (stale)" : ""}
      </span>
      <span className="truncate text-muted-foreground" title={totals}>
        {totals}
      </span>
      {s.headMoved && <p>Head changed to {s.headMoved.currentHead}</p>}
      {warning && <p>{warning}</p>}
    </div>
  );
}

function AnswerForm({
  plan,
  busy,
  send,
  cancel,
}: {
  plan: boolean;
  busy: boolean;
  send: (answer: string, feedback?: string) => Promise<void>;
  cancel: () => void;
}) {
  const [text, setText] = useState("");
  // Textarea values already normalize CR and CRLF to LF. Captain counts
  // Unicode code points for answers, while plan feedback uses UTF-16 units.
  const over = !plan && [...text].length > 4000;
  const blocked = busy || over || (plan ? !text.trim() : !/[^\s\u0085]/u.test(text));
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!blocked) void (plan ? send("Request changes", text) : send(text));
      }}
    >
      <Textarea
        aria-label={plan ? "Requested changes" : "Answer"}
        placeholder={plan ? "What should change?" : "Your answer…"}
        value={text}
        onChange={(e) => setText(e.target.value)}
        maxLength={plan ? 4000 : undefined}
        aria-invalid={over || undefined}
      />
      <div className="flex gap-2">
        <Button type="submit" disabled={blocked}>
          {plan ? "Request changes" : "Send answer"}
        </Button>
        {over && <p role="alert">Limit your answer to 4,000 characters.</p>}
        {plan && (
          <Button type="button" variant="ghost" disabled={busy} onClick={cancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

export function AskDetail({
  row,
  ask,
  original,
  report,
}: {
  row: Row;
  ask: Ask;
  original: () => void;
  report: (s: string) => void;
}) {
  const resolve = useWrite({ ...captain, method: "resolveAsk" });
  const dismiss = useWrite({ ...captain, method: "dismiss" });
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const access = ask.askKind === "access" && !ask.browser && !ask.steps && !!ask.task;
  // The banner also discovers sessions held by crew for a bare access ask.
  const crew = useRead({
    ...captain,
    method: "crew",
    input: { captainId: row.target },
    enabled: access,
  });
  const guided =
    !!ask.steps ||
    !!ask.browser ||
    (access &&
      (!crew.data ||
        crew.data.sessions?.some((s) => (s.issueId ?? s.task) === (ask.issueId ?? ask.task))));
  const plan = ask.askKind === "plan";
  const options = plan
    ? ["Approve", "Request changes", "Hold"]
    : ask.options.map((o) => (ask.askKind === "ship" && o === "Merge" ? "Ship" : o));

  async function send(answer?: string, changes?: string) {
    if (busy) return;
    setBusy(true);
    report("");
    try {
      if (answer === undefined) await dismiss.mutate({ captainId: row.target, key: ask.key });
      else {
        const result = await resolve.mutate({
          askId: ask.id,
          answer,
          ...(changes ? { feedback: changes.trim() } : {}),
        });
        if (result.state === "undelivered")
          report("Answer saved. Open the Captain thread to retry delivery.");
        else if (result.warnings.length) report(result.warnings.join(" "));
      }
    } catch (e) {
      setBusy(false);
      report(e instanceof Error ? e.message : "Captain unavailable. Try again.");
    }
  }
  return (
    <>
      <span className="truncate text-muted-foreground" title={ask.text}>
        {ask.askKind[0]?.toUpperCase()}
        {ask.askKind.slice(1)} · {new Date(ask.since).toLocaleString()}
      </span>
      {ask.detail && <p className="whitespace-pre-wrap wrap-anywhere">{ask.detail}</p>}
      {ask.askKind === "ship" && <ShipPreview ask={ask} captainId={row.target} />}
      {access && !crew.data && !crew.error ? (
        <div className="flex flex-col gap-2">
          {(options.length ? options : [""]).map((label) => (
            <Skeleton key={label} className="h-8 max-md:h-11 pointer-coarse:h-11" />
          ))}
        </div>
      ) : guided ? (
        <p>Continue in the Captain thread to complete this request.</p>
      ) : editing || !options.length ? (
        <AnswerForm plan={plan} busy={busy} send={send} cancel={() => setEditing(false)} />
      ) : (
        <div className="flex flex-col gap-2">
          {options.map((label, i) => (
            <div key={label} className="flex flex-col gap-1">
              <Button
                className="w-full justify-start"
                variant="outline"
                title={label}
                data-inbox-option={i + 1}
                disabled={busy}
                onClick={() =>
                  plan && label === "Request changes" ? setEditing(true) : void send(label)
                }
              >
                {i < 4 && <Kbd>{i + 1}</Kbd>}
                <span className="truncate">{label}</span>
              </Button>
              {ask.optionDetails?.[i] && (
                <p className="wrap-anywhere text-muted-foreground">{ask.optionDetails[i]}</p>
              )}
            </div>
          ))}
        </div>
      )}
      <div className="flex items-center justify-between gap-2">
        <Button variant="ghost" disabled={busy} onClick={() => void send()}>
          Dismiss
        </Button>
        <Button variant="outline" onClick={original}>
          Open Captain thread
        </Button>
      </div>
    </>
  );
}

// The badge hook cannot render AskFeed. Read only ids on the Agents
// badge cadence. An open pane updates this same cache on tag invalidations.
export function useCaptainBadge(client: QueryClient, ids: string[]) {
  const rpc = useRpc<typeof inbox>();
  const results = useQueries(
    {
      queries: ids.map((captainId) => ({
        queryKey: ["Captain", captainId],
        queryFn: ({ signal }: { signal: AbortSignal }) =>
          load(() => rpc.call("openAskIds", { captainId }), signal),
        refetchInterval: 60000,
      })),
    },
    client,
  );
  return results.flatMap((r, i) => r.data?.map((id) => "Captain:" + ids[i] + ":" + id) ?? []);
}
