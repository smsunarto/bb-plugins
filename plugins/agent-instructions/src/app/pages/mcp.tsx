import { experimental_Icon as Icon, useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Checkbox } from "@bb-plugins/ui/checkbox";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import { Switch } from "@bb-plugins/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { cn } from "../../../lib/utils.ts";
import type { LocalServer, McpHealth, McpServer } from "../../mcp/contract.ts";
import { GATEWAY } from "../../shared/gateway.ts";
import type { Targets } from "../../shared/targets.ts";
import { AgentStack, IconChip, LoadingChip, MachineChip, Universal } from "../chips.tsx";
import {
  messageOf,
  refreshMcp,
  retryFailed,
  useFreshScan,
  useMcp,
  useOpenedServer,
  useServers,
  useSources,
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
  TOUCH,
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

/** Why a sign-in did not start, and whether bb's own MCP settings are where to go on. */
type Problem = { message: string; inSettings: boolean };

/** Starts a server's sign-in, the same way wherever it is started from. */
function useBeginSignIn() {
  const client = useQueryClient();
  const navigate = useBbNavigate();
  const begin = useRpcMutation("mcpSignIn");
  return async (connection: string): Promise<"open" | "signed-in" | Problem> => {
    try {
      const started = await begin.mutateAsync({ connection, origin: window.location.origin });
      if (started.status === "settings") return { message: started.message, inSettings: true };
      const health = queryKey("mcpHealth", { connection });
      // A check on its way is from before the click. Invalidating alone would keep a first one.
      await client.cancelQueries({ queryKey: health });
      if (started.status === "open") {
        client.setQueryData<McpHealth>(health, { state: "sign-in", message: null });
        void client.invalidateQueries({ queryKey: health });
        navigate.openUrl(started.url);
      } else {
        void refreshMcp(client);
        await client.invalidateQueries({ queryKey: health });
      }
      return started.status;
    } catch (error) {
      return { message: messageOf(error), inSettings: false };
    }
  };
}

/**
 * Signs in to a server. Whether it is signed in is only ever what its last check found. While the
 * sign-in page is open in the browser, this keeps checking.
 */
function useSignIn(connection: string) {
  const client = useQueryClient();
  const begin = useBeginSignIn();
  const [phase, setPhase] = useState<"idle" | "starting" | "waiting">("idle");
  const [problem, setProblem] = useState<Problem | null>(null);
  const waiting = phase === "waiting";
  const signedIn =
    useRpcQuery(
      "mcpHealth",
      { connection },
      { enabled: waiting, refetchInterval: 3_000, retry: false },
    ).data?.state === "ok";
  useEffect(() => {
    if (!waiting) return;
    if (!signedIn) {
      const timer = setTimeout(() => setPhase("idle"), WAIT_FOR_SIGN_IN_MS);
      return () => clearTimeout(timer);
    }
    // oxlint-disable-next-line react/set-state-in-effect -- the check's answer ends the wait.
    setPhase("idle");
    void refreshMcp(client);
    return;
  }, [client, signedIn, waiting]);
  const start = async () => {
    setProblem(null);
    setPhase("starting");
    const begun = await begin(connection);
    setPhase(begun === "open" ? "waiting" : "idle");
    if (typeof begun !== "string") setProblem(begun);
  };
  return { start: () => void start(), busy: phase !== "idle", signedIn, problem };
}
type SignIn = ReturnType<typeof useSignIn>;

const SignInAct = ({ signIn: { start, busy, signedIn } }: { signIn: SignIn }) => (
  <Act
    icon={signedIn && !busy ? "Check" : "ai/sign-in"}
    disabled={busy || signedIn}
    onClick={start}
  >
    {busy ? "Waiting…" : signedIn ? "Signed in" : "Sign in"}
  </Act>
);

/** A link to bb's own MCP settings, which can do more with a connection than these pages. */
function SettingsLink({ connection }: { connection: string }) {
  const client = useQueryClient();
  // Settings replaces this page, so whatever is changed there is read on the way back.
  const forget = () => {
    for (const key of [queryKey("mcpServers"), queryKey("mcpHealth", { connection })])
      void client.invalidateQueries({ queryKey: key, refetchType: "none" });
  };
  // bb opens a plain link in place. The SDK's own call opens the plugin's overview instead.
  return (
    <Button asChild size="sm" variant="outline" className={TOUCH}>
      <a href={`/settings/plugins/${GATEWAY}`} onClick={forget}>
        <Icon name="Settings" className="size-3.5" aria-hidden />
        Open MCP settings
      </a>
    </Button>
  );
}

const InSettings = ({ connection, message }: { connection: string; message: string }) => (
  <Banner tone="warning" actions={<SettingsLink connection={connection} />}>
    <p className="min-w-0 break-words">{message}</p>
  </Banner>
);

const SignInProblem = ({ connection, problem }: { connection: string; problem: Problem }) =>
  problem.inSettings ? (
    <InSettings connection={connection} message={problem.message} />
  ) : (
    <Failed error={problem.message} />
  );

/** The sign-in of a server listed among others, with any problem on the same line. */
export function SignInButton({ connection }: { connection: string }) {
  const signIn = useSignIn(connection);
  const { problem } = signIn;
  return (
    <span className="flex min-w-0 items-center gap-2">
      {problem !== null && (
        <span
          className={cn(
            "min-w-0 truncate",
            problem.inSettings ? "text-warning-text" : "text-destructive-text",
          )}
          role="alert"
          title={problem.message}
        >
          {problem.message}
        </span>
      )}
      {problem?.inSettings === true ? (
        <SettingsLink connection={connection} />
      ) : (
        <SignInAct signIn={signIn} />
      )}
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
  approval: { tone: "warning", label: "Needs approval" },
  unreachable: { tone: "destructive", label: "Does not answer" },
};

export function McpServerPage({ id }: { id: string }) {
  useOpenedServer(id);
  const mcp = useMcp();
  const list = useServers();
  const server = mcp.servers.find((entry) => entry.id === id);
  const targets = useTargetNames();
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
  const signOut = useRpcMutation("mcpSignOut", { onSettled: () => refreshMcp(client, server.id) });
  const remove = useRemoveCopies();
  const signIn = useSignIn(server.id);
  const command = server.command !== undefined;
  const target = server.command ?? server.address ?? "";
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
        <FactRow label={command ? "Command" : "Address"}>
          <span className="truncate font-mono text-xs" title={target}>
            {target}
          </span>
        </FactRow>
        <FactRow
          label={command ? "Status" : "Sign-in"}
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
              <SignInAct signIn={signIn} />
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
              <span className="truncate">
                {!open ? state.label : command ? "Answers" : "Needs no sign-in"}
              </span>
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
      {health?.state === "approval" && (
        <InSettings
          connection={server.id}
          message={health.message ?? "bb runs this command only after you approve it."}
        />
      )}
      {health?.state === "sign-in" && signIn.problem !== null && (
        <SignInProblem connection={server.id} problem={signIn.problem} />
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
              onClick={() => void remove.run(server.id, copies)}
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
    let refused = false;
    setError(null);
    try {
      const { failed } = await mutation.mutateAsync({
        connection,
        places: places.map(({ hostId, key }) => ({ hostId, key })),
      });
      if (failed.length > 0) setError(failed.join(" "));
    } catch (thrown) {
      refused = true;
      setError(messageOf(thrown));
    } finally {
      // A refusal means bb's copy is not as its last check found it.
      await refreshMcp(client, refused ? connection : undefined);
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
  const [address, setAddress] = useState("");
  const [typedName, setTypedName] = useState<string | null>(null);
  const [signIn, setSignIn] = useState("browser");
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** In bb, but its sign-in did not start. */
  const [added, setAdded] = useState<{ connection: string; problem: Problem } | null>(null);
  const add = useRpcMutation("mcpAdd");
  const begin = useBeginSignIn();
  const name = typedName ?? nameFrom(address);
  const valid = /^https?:\/\/[^\s/]+/.test(address.trim());
  const ready = valid && name.trim() !== "" && (signIn !== "token" || token.trim() !== "");
  const only = mcp.movable.filter(({ reason }) => reason === null).length;
  const submit = async () => {
    setError(null);
    setBusy(true);
    try {
      const { connection, health } = await add.mutateAsync({
        name: name.trim(),
        url: address.trim(),
        ...(signIn === "token" ? { token: token.trim() } : {}),
      });
      const begun =
        signIn === "browser" && health.state === "sign-in" ? await begin(connection) : "open";
      void refreshMcp(client);
      if (typeof begun === "string") go({ page: "mcp", id: connection });
      else setAdded({ connection, problem: begun });
    } catch (thrown) {
      setError(messageOf(thrown));
    } finally {
      setBusy(false);
    }
  };
  if (mcp.unavailable !== null) return <Unavailable why={mcp.unavailable} retry={mcp.retry} />;
  // The form is gone by now, since sending it again would add the server twice.
  if (added !== null)
    return (
      <Column>
        <Heading title="Add server" />
        <Banner
          tone="info"
          icon={ICON.mcp}
          actions={
            <Act icon="ArrowRight" onClick={() => go({ page: "mcp", id: added.connection })}>
              Open server
            </Act>
          }
        >
          <p className="min-w-0 break-words">{name.trim()} is in bb, but not signed in yet.</p>
        </Banner>
        <SignInProblem {...added} />
      </Column>
    );
  return (
    <Column>
      <Heading title="Add server" />
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (ready && !busy) void submit();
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
              disabled={!ready || busy}
              className="max-md:w-full"
            >
              {busy ? "Adding…" : "Add server"}
            </Act>
          </div>
        </div>
      </form>
      {error !== null && <Failed error={error} />}
      {mcp.movable.length > 0 && (
        <Banner
          tone={only > 0 ? "info" : "plain"}
          icon={ICON.mcp}
          actions={
            <Act icon="ArrowRight" onClick={() => go({ page: "mcp-move" })}>
              {only > 0 ? "Move to bb" : "See why"}
            </Act>
          }
        >
          <p>
            {only === 0
              ? `Move to bb can't move the ${mcp.movable.length === 1 ? "server" : "servers"} in your agents' own settings.`
              : `${only === 1 ? "1 server is" : `${only} servers are`} only in your agents' own settings.`}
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
  reason ?? (needsValues.length > 0 ? "Asks for its token once" : null);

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
                    <div className="flex min-w-0 flex-1 gap-1 max-md:flex-col md:items-center md:gap-3.5">
                      <span
                        className={cn(
                          "truncate font-medium md:w-42 md:shrink-0",
                          off && "opacity-50",
                        )}
                        title={server.name}
                      >
                        {server.name}
                      </span>
                      <span className={cn("flex min-w-0 md:w-56 md:shrink-0", off && "opacity-50")}>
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
                      <MovedLink id={result.connection} servers={mcp.servers} />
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

function MovedLink({ id, servers }: { id: string | null; servers: readonly McpServer[] }) {
  const server = servers.find((entry) => entry.id === id);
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
