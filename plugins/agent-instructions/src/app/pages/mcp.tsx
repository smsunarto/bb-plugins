import { experimental_Icon as Icon, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Checkbox } from "@bb-plugins/ui/checkbox";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import { Switch } from "@bb-plugins/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { cn } from "../../../lib/utils.ts";
import type { LocalServer, McpHealth, McpServer } from "../../mcp/contract.ts";
import type { Targets } from "../../shared/targets.ts";
import { AgentStack, IconChip, LoadingChip, MachineChip, Universal } from "../chips.tsx";
import {
  messageOf,
  refreshMcp,
  retryFailed,
  useFreshScan,
  useMcp,
  useSources,
  useServers,
  useTargetNames,
  type McpState,
  type MovableServer,
} from "../data.ts";
import { Footer } from "../editing.tsx";
import { ICON } from "../icons.tsx";
import { Field, FormDialog } from "../new-dialogs.tsx";
import {
  Act,
  Banner,
  Column,
  Failed,
  Heading,
  ItemSkeleton,
  Missing,
  Nothing,
  PageLink,
  RowSkeletons,
  Search,
  useGo,
} from "../page.tsx";
import { queryKey, useRpcMutation, useRpcQuery } from "../rpc.ts";

const WAIT_FOR_SIGN_IN_MS = 3 * 60_000;

/** Where a server is set up: its agents, then their machines. */
export function Places({
  places,
  targets,
}: {
  places: readonly LocalServer[];
  targets: Targets | undefined;
}) {
  const agents = [
    ...new Map(
      places.map(({ agent, agentName }) => [agent, { id: agent, name: agentName }]),
    ).values(),
  ];
  const hosts = [...new Set(places.map(({ hostId }) => hostId))];
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <AgentStack agents={agents} />
      {hosts.map((id) => {
        if (targets === undefined) return <LoadingChip key={id} />;
        const host = targets.hosts.find((entry) => entry.id === id);
        return <MachineChip key={id} host={host} name={host?.name ?? id} />;
      })}
    </span>
  );
}

/** Opens a server's sign-in page and watches until bb's copy answers. */
export function useSignIn(connection: string) {
  const client = useQueryClient();
  const navigate = useBbNavigate();
  const [waiting, setWaiting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const begin = useRpcMutation("mcpSignIn");
  const health = useRpcQuery(
    "mcpHealth",
    { connection, fresh: true },
    { enabled: waiting, refetchInterval: 3_000, staleTime: 0, gcTime: 0, retry: false },
  );
  const done = waiting && health.data?.state === "ok";
  useEffect(() => {
    if (!done) return;
    // oxlint-disable-next-line react/set-state-in-effect -- the poll's answer ends the wait.
    setWaiting(false);
    void refreshMcp(client);
  }, [client, done]);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setWaiting(false), WAIT_FOR_SIGN_IN_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  const start = async () => {
    setProblem(null);
    try {
      const { url, message } = await begin.mutateAsync({
        connection,
        origin: window.location.origin,
      });
      if (url === null) setProblem(message ?? "This server did not start a sign-in.");
      else {
        navigate.openUrl(url);
        setWaiting(true);
      }
    } catch (error) {
      setProblem(messageOf(error));
    }
  };
  return { start: () => void start(), waiting: waiting || begin.isPending, problem };
}

export function SignInButton({
  connection,
  label = "Sign in",
}: {
  connection: string;
  label?: string;
}) {
  const { start, waiting, problem } = useSignIn(connection);
  return (
    <span className="flex min-w-0 items-center gap-2">
      {problem !== null && (
        <span className="min-w-0 truncate text-destructive-text" role="alert" title={problem}>
          {problem}
        </span>
      )}
      <Act icon="ai/sign-in" disabled={waiting} onClick={start}>
        {waiting ? "Waiting…" : label}
      </Act>
    </span>
  );
}

/** Why bb has no servers to show: its gateway is missing, or its list could not be read. */
const Unavailable = ({ why, retry }: { why: string; retry: McpState["retry"] }) => (
  <Column>
    {retry !== null ? (
      <Failed error={why} retry={retry} />
    ) : (
      <Banner tone="plain" icon={ICON.mcp}>
        <p>{why}</p>
      </Banner>
    )}
  </Column>
);

function FactRow({
  label,
  children,
  end,
}: {
  label: string;
  children: ReactNode;
  end?: ReactNode;
}) {
  return (
    <div className="flex min-h-10.5 min-w-0 items-center gap-3 border-b border-border py-1 last:border-b-0 max-md:min-h-12">
      <span className="w-20 shrink-0 text-muted-foreground max-md:w-18">{label}</span>
      <span className="flex min-w-0 flex-1 items-center gap-2">{children}</span>
      {end}
    </div>
  );
}

const STATE: Record<
  McpHealth["state"],
  { tone: "success" | "warning" | "destructive"; label: string }
> = {
  ok: { tone: "success", label: "Signed in" },
  "sign-in": { tone: "warning", label: "Signed out" },
  unreachable: { tone: "destructive", label: "Does not answer" },
};

export function McpServerPage({ id }: { id: string }) {
  const mcp = useMcp();
  const list = useServers();
  const targets = useTargetNames();
  const server = mcp.servers.find((entry) => entry.id === id);
  if (mcp.unavailable !== null) return <Unavailable why={mcp.unavailable} retry={mcp.retry} />;
  if (server === undefined)
    return (
      <Missing list={list} loading={<ItemSkeleton facts={3} />}>
        This server is no longer in bb.
      </Missing>
    );
  return (
    <Server
      key={id}
      server={server}
      health={mcp.health.get(id)}
      copies={mcp.copies.get(server.slug) ?? []}
      targets={targets}
    />
  );
}

function Server({
  server,
  health,
  copies,
  targets,
}: {
  server: McpServer;
  health: McpHealth | null | undefined;
  copies: readonly LocalServer[];
  targets: Targets | undefined;
}) {
  const client = useQueryClient();
  const sources = useSources();
  const signOut = useRpcMutation("mcpSignOut", { onSettled: () => refreshMcp(client) });
  const remove = useRemoveCopies();
  const project = sources.isPending
    ? undefined
    : (sources.data?.projects.find(({ id }) => id === server.projectId)?.name ?? server.projectId);
  const state = health ? STATE[health.state] : undefined;
  // A server without a sign-in answers without one, so there is nothing to sign out of.
  const open = health?.state === "ok" && !server.signedIn;
  return (
    <Column>
      <Heading title={server.name}>
        {server.projectId === null ? (
          <Universal named />
        ) : project == null ? (
          <LoadingChip />
        ) : (
          <IconChip name={ICON.project}>{project}</IconChip>
        )}
      </Heading>
      <div className="flex flex-col rounded-lg border border-border px-3.5 max-md:rounded-none max-md:border-0 max-md:px-0">
        <FactRow label="Address">
          <span className="truncate font-mono text-xs" title={server.address}>
            {server.address}
          </span>
        </FactRow>
        <FactRow
          label="Sign-in"
          end={
            !server.enabled ? undefined : server.signedIn && health?.state === "ok" ? (
              <Act
                icon="ai/sign-out"
                variant="ghost"
                disabled={signOut.isPending}
                onClick={() => signOut.mutate({ connection: server.id })}
              >
                Sign out
              </Act>
            ) : health?.state === "sign-in" ? (
              <SignInButton connection={server.id} />
            ) : health === null ? (
              <Act
                icon="ai/revert"
                variant="ghost"
                onClick={() => void retryFailed(client, ["mcpHealth"])}
              >
                Try again
              </Act>
            ) : undefined
          }
        >
          {!server.enabled ? (
            <span className="text-muted-foreground">Turned off</span>
          ) : health === null ? (
            <span className="truncate text-muted-foreground">Could not check</span>
          ) : state === undefined ? (
            <Skeleton className="h-3.5 w-20" />
          ) : (
            <>
              <StatusDot tone={state.tone} />
              <span className="truncate">{open ? "Needs no sign-in" : state.label}</span>
            </>
          )}
        </FactRow>
        <FactRow label="Projects">
          {server.projectId === null ? (
            <span className="truncate text-muted-foreground">Any project</span>
          ) : project == null ? (
            <Skeleton className="h-3.5 w-24" />
          ) : (
            <span className="truncate">{project}</span>
          )}
        </FactRow>
      </div>
      {health?.state === "unreachable" && health.message !== null && (
        <Failed error={health.message} />
      )}
      {copies.length > 0 && (
        <Banner
          tone="info"
          icon={ICON.duplicates}
          actions={
            <Act
              icon="Trash2"
              variant="destructive"
              disabled={remove.busy || health?.state !== "ok"}
              onClick={() => void remove.run(server.slug, copies)}
            >
              {copies.length === 1 ? "Remove that copy" : `Remove ${copies.length} copies`}
            </Act>
          }
        >
          <span className="shrink-0">Also set up in</span>
          <Places places={copies} targets={targets} />
        </Banner>
      )}
      {remove.error !== null && <Failed error={remove.error} />}
      {server.enabled && health?.state === "ok" && <Tools connection={server.id} />}
    </Column>
  );
}

/** Takes bb's duplicates out of agents' own settings; the server checks bb's copy first. */
export function useRemoveCopies() {
  const client = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const mutation = useRpcMutation("mcpRemoveCopies");
  const run = async (connection: string, places: readonly LocalServer[]) => {
    setError(null);
    try {
      const { failed } = await mutation.mutateAsync({
        connection,
        places: places.map(({ hostId, key }) => ({ hostId, key })),
      });
      if (failed.length > 0) setError(failed.join(" "));
    } catch (thrown) {
      setError(messageOf(thrown));
    } finally {
      await refreshMcp(client);
    }
  };
  return { run, error, busy: mutation.isPending };
}

function Tools({ connection }: { connection: string }) {
  const client = useQueryClient();
  const key = queryKey("mcpTools", { connection });
  const tools = useRpcQuery("mcpTools", { connection }, { staleTime: 60_000 });
  const [query, setQuery] = useState("");
  const setTool = useRpcMutation("mcpSetTool", {
    // The switch moves at once, and the next read corrects it if bb refused.
    onMutate: ({ tool, enabled }) => {
      client.setQueryData<typeof tools.data>(key, (now) =>
        now === undefined
          ? now
          : {
              tools: now.tools.map((entry) =>
                entry.name === tool ? { ...entry, enabled } : entry,
              ),
            },
      );
    },
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  });
  const wanted = query.trim().toLowerCase();
  const all = tools.data?.tools ?? [];
  const shown = all.filter(({ name, title, description }) =>
    `${name}\n${title ?? ""}\n${description ?? ""}`.toLowerCase().includes(wanted),
  );
  return (
    <section aria-label="Tools" className="flex flex-col">
      <div className="flex min-h-9 items-center gap-3 pb-1">
        <h2 className="flex-1 truncate font-semibold">Tools</h2>
        {all.length > 8 && (
          <Search label="Find a tool" value={query} onChange={setQuery} className="h-7 max-w-55" />
        )}
      </div>
      {setTool.isError && <Failed error={setTool.error.message} />}
      {tools.data === undefined ? (
        tools.isError ? (
          <Failed error={tools.error.message} retry={() => void tools.refetch()} />
        ) : (
          <RowSkeletons rows={6} className="px-0 max-md:h-15" />
        )
      ) : (
        <ul>
          {shown.map(({ name, title, description, enabled }) => (
            <li
              key={name}
              className="flex min-h-10 min-w-0 items-center gap-3 border-b border-border max-md:min-h-15"
            >
              <div
                className={cn(
                  "flex min-w-0 flex-1 flex-col md:flex-row md:items-center md:gap-3",
                  !enabled && "opacity-50",
                )}
              >
                <span className="truncate font-mono text-xs md:w-50 md:shrink-0" title={name}>
                  {name}
                </span>
                <span
                  className="min-w-0 flex-1 truncate text-muted-foreground"
                  title={description ?? title ?? ""}
                >
                  {description ?? title}
                </span>
              </div>
              <Switch
                aria-label={`${name} on`}
                checked={enabled}
                onCheckedChange={(next) =>
                  setTool.mutate({ connection, tool: name, enabled: next })
                }
              />
            </li>
          ))}
          {shown.length === 0 && (
            <li>
              <Nothing>
                {all.length === 0 ? "This server has no tools." : "No tool matches."}
              </Nothing>
            </li>
          )}
        </ul>
      )}
    </section>
  );
}

const SIGN_INS = [
  { value: "browser", label: "In the browser" },
  { value: "token", label: "Token" },
  { value: "none", label: "None" },
];

/** `https://roadmap.example.com/mcp` suggests "Roadmap". */
export function nameFrom(address: string): string {
  try {
    const parts = new URL(address).hostname.split(".");
    const name = parts.find((part) => !/^(?:mcp|api|www|app)$/.test(part)) ?? "";
    return name === "" ? "" : name[0]!.toUpperCase() + name.slice(1);
  } catch {
    return "";
  }
}

export function McpAddPage() {
  const mcp = useMcp();
  const go = useGo();
  const client = useQueryClient();
  const navigate = useBbNavigate();
  const [address, setAddress] = useState("");
  const [typedName, setTypedName] = useState<string | null>(null);
  const [signIn, setSignIn] = useState("browser");
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const add = useRpcMutation("mcpAdd");
  const begin = useRpcMutation("mcpSignIn");
  const name = typedName ?? nameFrom(address);
  const valid = /^https?:\/\/[^\s/]+/.test(address.trim());
  const ready = valid && name.trim() !== "" && (signIn !== "token" || token.trim() !== "");
  const only = mcp.movable.filter(({ reason }) => reason === null).length;
  const submit = async () => {
    setError(null);
    try {
      const { connection, health } = await add.mutateAsync({
        name: name.trim(),
        url: address.trim(),
        ...(signIn === "token" ? { token: token.trim() } : {}),
      });
      if (signIn === "browser" && health.state === "sign-in") {
        const { url } = await begin.mutateAsync({ connection, origin: window.location.origin });
        if (url !== null) navigate.openUrl(url);
      }
      void refreshMcp(client);
      go({ page: "mcp", id: connection });
    } catch (thrown) {
      setError(messageOf(thrown));
    }
  };
  if (mcp.unavailable !== null) return <Unavailable why={mcp.unavailable} retry={mcp.retry} />;
  return (
    <Column>
      <Heading title="Add server" />
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready && !add.isPending) void submit();
        }}
      >
        <div className="flex gap-3 max-md:flex-col">
          <Field
            label="Address"
            type="url"
            inputMode="url"
            placeholder="https://"
            first
            autoComplete="off"
            value={address}
            onChange={setAddress}
          />
          <Field
            label="Name"
            maxLength={80}
            autoComplete="off"
            value={name}
            onChange={setTypedName}
          />
        </div>
        {signIn === "token" && (
          <Field
            label="Token"
            type="password"
            autoComplete="off"
            value={token}
            onChange={setToken}
          />
        )}
        <div className="flex flex-col gap-1.5">
          <span className="text-xs text-muted-foreground">Sign-in</span>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <ToggleGroup
              type="single"
              spacing={0}
              aria-label="Sign-in"
              value={signIn}
              onValueChange={(next) => next !== "" && setSignIn(next)}
              className="rounded-lg bg-muted p-0.5"
            >
              {SIGN_INS.map(({ value, label }) => (
                <ToggleGroupItem key={value} value={value} className="rounded-md px-3">
                  {label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <Act
              icon="Plus"
              type="submit"
              variant="default"
              disabled={!ready || add.isPending}
              className="max-md:w-full"
            >
              {add.isPending ? "Adding…" : "Add server"}
            </Act>
          </div>
        </div>
      </form>
      {error !== null && <Failed error={error} />}
      {only > 0 && (
        <Banner
          tone="info"
          icon={ICON.mcp}
          actions={
            <Act icon="ArrowRight" onClick={() => go({ page: "mcp-move" })}>
              Move to bb
            </Act>
          }
        >
          <p>
            {only === 1 ? "1 server is" : `${only} servers are`} only in your agents' own settings.
          </p>
        </Banner>
      )}
    </Column>
  );
}

type Outcome = {
  tone: "success" | "warning" | "error";
  text: string;
  connection: string | null;
  next: "sign-in" | "values" | null;
};

const noteOn = ({ reason, needsValues }: MovableServer): string | null =>
  reason !== null
    ? /command/i.test(reason)
      ? "Runs as a command, which bb can't connect to yet"
      : reason
    : needsValues.length > 0
      ? "Asks for its token once"
      : null;

/** Moves servers one after another: two can live in the same settings file. */
export function McpMovePage() {
  const mcp = useMcp();
  useFreshScan();
  const targets = useTargetNames();
  const client = useQueryClient();
  const move = useRpcMutation("mcpMove");
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const [results, setResults] = useState<
    ReadonlyMap<string, { server: MovableServer; outcome: Outcome }>
  >(new Map());
  const [moving, setMoving] = useState<string | null>(null);
  const [asking, setAsking] = useState<MovableServer[]>([]);
  if (mcp.unavailable !== null) return <Unavailable why={mcp.unavailable} retry={mcp.retry} />;
  // One that moved has left the settings, so its row stays from the result.
  const listed = [
    ...mcp.movable,
    ...[...results.values()]
      .map(({ server }) => server)
      .filter(({ key }) => !mcp.movable.some((entry) => entry.key === key)),
  ];
  const ready = mcp.movable.filter(({ key, reason }) => reason === null && !skipped.has(key));

  const send = async (server: MovableServer, values?: Record<string, string>) => {
    setMoving(server.key);
    let outcome: Outcome;
    try {
      const result = await move.mutateAsync({
        places: server.places.map(({ hostId, key }) => ({ hostId, key })),
        ...(values === undefined ? {} : { values }),
      });
      outcome =
        result.outcome === "moved"
          ? { tone: "success", text: "Moved", connection: result.connection, next: null }
          : {
              tone: result.outcome === "kept" ? "warning" : "error",
              text:
                result.next === "sign-in"
                  ? "Sign in, then move it again to finish"
                  : result.next === "values"
                    ? "Its token did not work"
                    : (result.message ?? "Not moved"),
              connection: result.connection,
              next: result.next,
            };
    } catch (error) {
      outcome = { tone: "error", text: messageOf(error), connection: null, next: null };
    }
    setResults((now) => new Map(now).set(server.key, { server, outcome }));
    setMoving(null);
  };
  const start = async () => {
    const plain = ready.filter(({ needsValues }) => needsValues.length === 0);
    for (const server of plain) await send(server);
    await refreshMcp(client);
    setAsking(ready.filter(({ needsValues }) => needsValues.length > 0));
  };
  const answered = async (server: MovableServer, values: Record<string, string> | null) => {
    setAsking((now) => now.filter(({ key }) => key !== server.key));
    if (values === null) return;
    await send(server, values);
    await refreshMcp(client);
  };
  return (
    <>
      <Column>
        <Heading title="Move to bb" />
        <p className="text-[15px] leading-6 text-muted-foreground">
          Moving a server lets every agent use it, and removes it from the settings of the agents
          that have it now.
        </p>
        {listed.length === 0 ? (
          mcp.scan.pending ? (
            <RowSkeletons rows={4} className="h-12 px-0" />
          ) : mcp.scan.error !== null ? (
            <Failed error={mcp.scan.error} retry={mcp.scan.retry} />
          ) : (
            <Nothing>Every server your agents use is in bb.</Nothing>
          )
        ) : (
          <div className="flex flex-col">
            <div className="flex h-8 items-center gap-3.5 border-b border-border text-xs text-muted-foreground max-md:hidden">
              <span className="w-4" />
              <span className="w-3.5" />
              <span className="w-42 shrink-0">Server</span>
              <span className="w-56 shrink-0">Now in</span>
            </div>
            <ul>
              {listed.map((server) => {
                const result = results.get(server.key)?.outcome;
                const note = moving === server.key ? "Moving…" : (result?.text ?? noteOn(server));
                const off = server.reason !== null;
                return (
                  <li
                    key={server.key}
                    className="flex min-h-12 min-w-0 items-center gap-3.5 border-b border-border py-2"
                  >
                    {off || result?.tone === "success" ? (
                      <span className="flex w-4 shrink-0 justify-center">
                        {result?.tone === "success" && (
                          <Icon name="Check" className="size-4 text-success" aria-hidden />
                        )}
                      </span>
                    ) : (
                      <Checkbox
                        aria-label={`Move ${server.name}`}
                        checked={!skipped.has(server.key)}
                        disabled={moving !== null}
                        onCheckedChange={(checked) =>
                          setSkipped((now) => {
                            const next = new Set(now);
                            if (checked === true) next.delete(server.key);
                            else next.add(server.key);
                            return next;
                          })
                        }
                        className="data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground"
                      />
                    )}
                    <Icon
                      name={ICON.mcp}
                      className={cn(
                        "size-3.5 shrink-0 text-muted-foreground max-md:hidden",
                        off && "opacity-50",
                      )}
                      aria-hidden
                    />
                    <div
                      className={cn(
                        "flex min-w-0 flex-1 gap-1 max-md:flex-col md:items-center md:gap-3.5",
                        off && "opacity-50",
                      )}
                    >
                      <span
                        className="truncate font-medium md:w-42 md:shrink-0"
                        title={server.name}
                      >
                        {server.name}
                      </span>
                      <span className="flex min-w-0 md:w-56 md:shrink-0">
                        <Places places={server.places} targets={targets} />
                      </span>
                      {note !== null && (
                        <span
                          title={note}
                          className={cn(
                            "min-w-0 flex-1 truncate text-muted-foreground",
                            result?.tone === "error" && "text-destructive-text",
                            result?.tone === "warning" && "text-warning-text",
                          )}
                        >
                          {note}
                        </span>
                      )}
                    </div>
                    {result?.next === "sign-in" && result.connection !== null && (
                      <SignInButton connection={result.connection} />
                    )}
                    {result?.tone === "success" && (
                      <MovedLink slug={result.connection} servers={mcp.servers} />
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </Column>
      {ready.length > 0 && (
        <Footer className="justify-end">
          <Act
            icon="ArrowRight"
            variant="default"
            disabled={moving !== null}
            className="max-md:h-12 max-md:w-full"
            onClick={() => void start()}
          >
            {moving === null ? `Move ${ready.length} to bb` : "Moving…"}
          </Act>
        </Footer>
      )}
      {asking[0] !== undefined && (
        <ValuesDialog
          key={asking[0].key}
          server={asking[0]}
          onAnswer={(values) => void answered(asking[0]!, values)}
        />
      )}
    </>
  );
}

function MovedLink({ slug, servers }: { slug: string | null; servers: readonly McpServer[] }) {
  const server = servers.find((entry) => entry.slug === slug);
  if (server === undefined) return null;
  return (
    <PageLink
      route={{ page: "mcp", id: server.id }}
      className="shrink-0 rounded-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline max-md:flex max-md:min-h-11 max-md:items-center"
    >
      Open
    </PageLink>
  );
}

/** Asks for the headers bb never copies out of an agent's settings. */
function ValuesDialog({
  server,
  onAnswer,
}: {
  server: MovableServer;
  onAnswer: (values: Record<string, string> | null) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  return (
    <FormDialog
      open
      title={`Token for ${server.name}`}
      action="Move to bb"
      icon="ArrowRight"
      busy={false}
      error={null}
      ready={server.needsValues.every((name) => (values[name] ?? "").trim() !== "")}
      onClose={() => onAnswer(null)}
      onSubmit={() => onAnswer(values)}
    >
      {server.needsValues.map((name, index) => (
        <Field
          key={name}
          label={name}
          type="password"
          autoComplete="off"
          first={index === 0}
          value={values[name] ?? ""}
          onChange={(value) => setValues((now) => ({ ...now, [name]: value }))}
        />
      ))}
    </FormDialog>
  );
}
