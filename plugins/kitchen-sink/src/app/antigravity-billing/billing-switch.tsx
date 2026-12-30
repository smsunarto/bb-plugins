import type { ExperimentalSidebarFooterDisclosureProps } from "@get-bb/plugin-sdk/app";
import { experimental_Icon as Icon, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "@bb-plugins/ui/button";
import { Input } from "@bb-plugins/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@bb-plugins/ui/item";
import { Separator } from "@bb-plugins/ui/separator";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { Switch } from "@bb-plugins/ui/switch";
import type { AntigravityBilling } from "../../shared/antigravity-billing.ts";
import { queryClient } from "../query.ts";
import { CloudSpend } from "./cloud-spend.tsx";
import { queryKey, useRpcMutation, useRpcQuery } from "../rpc.ts";

const STATE_KEY = queryKey("antigravityBilling", {});
const store = (result: AntigravityBilling) => queryClient.setQueryData(STATE_KEY, result);

type Account = AntigravityBilling["accounts"]["list"][number];

/** One choice: a saved Google account on the plan, the plan as signed in, or Google Cloud. */
type Choice = {
  key: string;
  title: string;
  description: string;
  input: { mode: "plan" | "cloud"; account?: string };
  checked: boolean;
};

const REASONS = {
  "ran-out": "ran out",
  reset: "quota back",
  "sign-in": "sign-in failed",
  order: "new order",
} as const;

/** A time today, else with its weekday, else with its date. */
function timeLabel(at: number): string {
  const day = (time: number) => new Date(time).setHours(0, 0, 0, 0);
  const days = Math.abs(Math.round((day(at) - day(Date.now())) / 86_400_000));
  return new Intl.DateTimeFormat(undefined, {
    ...(days === 0 ? {} : days < 7 ? { weekday: "short" } : { month: "short", day: "numeric" }),
    hour: "numeric",
    minute: "2-digit",
  }).format(at);
}

function accountDescription(account: Account): string {
  if (account.signInFailed) return "Can't sign in";
  if (account.outUntil !== null) return `Out until ${timeLabel(account.outUntil)}`;
  return account.plan ?? "Google AI plan";
}

function planChoices({ mode, accounts }: AntigravityBilling): Choice[] {
  if (!accounts.supported || accounts.list.length === 0) {
    return [
      {
        key: "plan",
        title: "Google AI plan",
        description: "Antigravity subscription quota",
        input: { mode: "plan" },
        checked: mode === "plan",
      },
    ];
  }
  return accounts.list.map((account) => ({
    key: `plan:${account.email}`,
    title: account.email,
    description: accountDescription(account),
    input: { mode: "plan", account: account.email },
    checked: mode === "plan" && accounts.active === account.email,
  }));
}

function autoSwitchDescription({ mode, accounts, autoSwitch }: AntigravityBilling): string {
  if (!autoSwitch.enabled) return "Stays on the account you pick";
  if (mode === "cloud") return "Paused while Google Cloud is on";
  const refused = accounts.list.filter((account) => account.signInFailed);
  if (refused.length === accounts.list.length) return "No account can sign in";
  if (autoSwitch.allOutUntil !== null) {
    // Their rows say which one, and until when.
    if (refused.length > 0) {
      return `${accounts.list.length - refused.length} out · ${refused.length} can't sign in`;
    }
    const all = accounts.list.length === 2 ? "Both" : "All";
    return `${all} out · back ${timeLabel(autoSwitch.allOutUntil)}`;
  }
  if (autoSwitch.lastSwitch !== null) {
    const { at, reason } = autoSwitch.lastSwitch;
    return `Switched ${timeLabel(at)} · ${REASONS[reason]}`;
  }
  return "When an account runs out";
}

/** Sidebar-footer disclosure: pick what Antigravity uses, and the order it moves through when an account runs out. */
export function AntigravityBillingSwitch(_props: ExperimentalSidebarFooterDisclosureProps) {
  return (
    <QueryClientProvider client={queryClient}>
      <BillingSwitch />
    </QueryClientProvider>
  );
}

function BillingSwitch() {
  const [adding, setAdding] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  /** A read already on its way would put the state from before the change back. */
  const change = (what: string) => ({
    onMutate: () => {
      setFailure(null);
      void queryClient.cancelQueries({ queryKey: STATE_KEY });
    },
    onSuccess: store,
    onError: (error: Error) => setFailure(`${what}: ${error.message}`),
  });
  const save = useRpcMutation("setAntigravityBilling", change("Couldn't switch"));
  const order = useRpcMutation("setAntigravityAccountOrder", change("Couldn't save the order"));
  const auto = useRpcMutation("setAntigravityAutoSwitch", change("Couldn't save"));
  const busy = save.isPending || order.isPending || auto.isPending;
  const connected = useRealtimeConnectionState() === "connected";
  const state = useRpcQuery(
    "antigravityBilling",
    {},
    {
      staleTime: 10_000,
      // An automatic switch can happen while the menu is open. A hidden page doesn't ask.
      refetchInterval: ({ state: { data: shown } }) =>
        !busy &&
        connected &&
        shown?.mode === "plan" &&
        shown.autoSwitch.enabled &&
        shown.accounts.list.length > 1 &&
        30_000,
    },
  );
  const data = state.data;
  const pendingKey = save.isPending
    ? `${save.variables.mode}${save.variables.account ? `:${save.variables.account}` : ""}`
    : null;
  const emails = data?.accounts.supported ? data.accounts.list.map(({ email }) => email) : [];
  const ordered = emails.length > 1;
  const row = (choice: Choice, lead: ReactNode, moveUp?: () => void) => (
    <ChoiceRow
      key={choice.key}
      choice={choice}
      lead={lead}
      busy={busy}
      pending={pendingKey === choice.key}
      pick={() => save.mutate(choice.input)}
      ordered={ordered}
      moveUp={moveUp}
    />
  );

  return (
    <div className="flex w-full min-w-0 flex-col gap-1 p-1">
      <div className="truncate px-2 pt-1 text-xs font-medium text-muted-foreground">
        Antigravity
      </div>
      {data ? (
        <fieldset
          aria-label="Antigravity account"
          className="m-0 flex min-w-0 flex-col gap-0.5 border-0 p-0"
        >
          {planChoices(data).map((choice, index) =>
            row(
              choice,
              ordered ? index + 1 : <Icon name="UserRound" className="size-3.5" aria-hidden />,
              index > 0 ? () => order.mutate({ emails: movedUp(emails, index) }) : undefined,
            ),
          )}
          {row(
            {
              key: "cloud",
              title: "Google Cloud",
              description: data.quotaProject
                ? `Bills ${data.quotaProject}`
                : "Bills the gcloud ADC project",
              input: { mode: "cloud" },
              checked: data.mode === "cloud",
            },
            <Icon name="Cloud" className="size-3.5" aria-hidden />,
          )}
          {data.accounts.supported && !adding ? (
            <Item asChild size="row">
              <button type="button" disabled={busy} onClick={() => setAdding(true)}>
                <Lead>
                  <Icon name="Plus" className="size-3.5" aria-hidden />
                </Lead>
                <ItemContent>
                  <ItemTitle className="text-muted-foreground">Add Google account</ItemTitle>
                </ItemContent>
              </button>
            </Item>
          ) : null}
        </fieldset>
      ) : state.error && !state.isFetching ? (
        <div className="flex items-center gap-2 px-2 pb-1 text-xs text-destructive max-md:min-h-11 max-md:pb-0 pointer-coarse:min-h-11 pointer-coarse:pb-0">
          <span className="min-w-0 flex-1 truncate">Couldn't read the Antigravity account</span>
          <Button size="sm" variant="ghost" onClick={() => void state.refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <output aria-label="Loading accounts" className="flex flex-col gap-0.5">
          <Skeleton className="h-11" />
          <Skeleton className="h-11" />
        </output>
      )}
      {adding ? <AddAccount close={() => setAdding(false)} /> : null}
      {data && ordered ? (
        <AutoSwitchRow
          description={autoSwitchDescription(data)}
          checked={auto.isPending ? auto.variables.enabled : data.autoSwitch.enabled}
          disabled={busy}
          change={(enabled) => auto.mutate({ enabled })}
        />
      ) : null}
      {failure ? (
        <div className="truncate px-2 pb-1 text-xs text-destructive" title={failure}>
          {failure}
        </div>
      ) : data ? (
        <div className="truncate px-2 pb-1 text-xs text-muted-foreground">
          Applies from the next message
        </div>
      ) : null}
      <Separator className="my-0.5" />
      <CloudSpend />
    </div>
  );
}

function AutoSwitchRow(props: {
  description: string;
  checked: boolean;
  disabled: boolean;
  change(enabled: boolean): void;
}) {
  const id = useId();
  return (
    <Item asChild size="row" className="max-md:min-h-11 pointer-coarse:min-h-11">
      <label htmlFor={id}>
        <ItemContent>
          <ItemTitle className="text-foreground">Switch automatically</ItemTitle>
          <ItemDescription className="truncate" title={props.description}>
            {props.description}
          </ItemDescription>
        </ItemContent>
        <Switch
          id={id}
          aria-label="Switch automatically"
          checked={props.checked}
          disabled={props.disabled}
          onCheckedChange={props.change}
        />
      </label>
    </Item>
  );
}

function movedUp(emails: readonly string[], index: number): string[] {
  const next = [...emails];
  next.splice(index - 1, 0, ...next.splice(index, 1));
  return next;
}

/** The narrow first column: an account's place in the order, or an icon. */
function Lead(props: { children: ReactNode }) {
  return (
    <span className="flex w-4 shrink-0 justify-center text-xs text-muted-foreground tabular-nums">
      {props.children}
    </span>
  );
}

function ChoiceRow(props: {
  choice: Choice;
  lead: ReactNode;
  busy: boolean;
  pending: boolean;
  pick(): void;
  /** Keeps room for the up button, so every check mark lines up. */
  ordered: boolean;
  /** Left out for the first account and for choices without an order. */
  moveUp: (() => void) | undefined;
}) {
  const { choice, moveUp } = props;
  return (
    <div className="flex min-w-0 items-center">
      <Item asChild size="row" className="min-w-0 flex-1">
        <button
          type="button"
          aria-pressed={choice.checked}
          disabled={props.busy}
          onClick={() => {
            if (!choice.checked) props.pick();
          }}
        >
          <Lead>{props.lead}</Lead>
          <ItemContent>
            <ItemTitle className="text-foreground" title={choice.title}>
              {choice.title}
            </ItemTitle>
            <ItemDescription className="truncate">{choice.description}</ItemDescription>
          </ItemContent>
          <ItemActions className="w-4 shrink-0 justify-end">
            {props.pending ? (
              <Spinner className="size-3.5" />
            ) : choice.checked ? (
              <Icon name="Check" className="size-4" aria-hidden />
            ) : null}
          </ItemActions>
        </button>
      </Item>
      {props.ordered ? (
        // On a phone the button's 44px target fills this column and stays off the row.
        <span className="flex w-7 shrink-0 justify-center max-md:w-11 pointer-coarse:w-11">
          {moveUp ? (
            <Button
              size="icon-xs"
              variant="ghost"
              tone="muted"
              aria-label={`Move ${choice.title} up`}
              disabled={props.busy}
              onClick={moveUp}
            >
              <Icon name="ArrowUp" className="size-3.5" aria-hidden />
            </Button>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

/** Google sign-in for one more account: open Google's page, paste the code it shows. */
function AddAccount(props: { close(): void }) {
  const [code, setCode] = useState("");
  const start = useRpcQuery(
    "startAntigravityLogin",
    {},
    {
      staleTime: Number.POSITIVE_INFINITY,
      gcTime: 0,
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    },
  );
  const cancel = useRpcMutation("cancelAntigravityLogin");
  const finish = useRpcMutation("finishAntigravityLogin", {
    onMutate: () => void queryClient.cancelQueries({ queryKey: STATE_KEY }),
    onSuccess: (result) => {
      store(result);
      props.close();
    },
    // agy's sign-in ends with any code it was given, so a retry needs a new link.
    onError: () => {
      setCode("");
      void start.refetch();
    },
  });
  // While a new link loads, the last one's id is spent.
  const loginId = start.isFetching ? undefined : start.data?.loginId;
  // However this closes, `agy login` ends with it. One that was given its code finishes first.
  const end = useRef(() => {});
  useEffect(() => {
    end.current = () => cancel.mutate({ loginId });
  });
  useEffect(() => () => end.current(), []);

  return (
    <form
      aria-label="Add Google account"
      className="flex min-w-0 flex-col gap-1.5 rounded-md bg-muted/40 p-2 text-xs"
      onSubmit={(event) => {
        event.preventDefault();
        if (loginId && code.trim()) finish.mutate({ loginId, code: code.trim() });
      }}
    >
      {start.isFetching ? (
        <output aria-label="Starting Google sign-in" className="flex flex-col gap-1.5">
          <Skeleton className="h-8" />
          <Skeleton className="h-4" />
          <Skeleton className="h-9" />
        </output>
      ) : start.data ? (
        <>
          <Button asChild size="sm" variant="secondary">
            <a href={start.data.url} target="_blank" rel="noopener noreferrer">
              Sign in with Google
            </a>
          </Button>
          <div className="truncate text-muted-foreground">Then paste the code Google shows:</div>
          <Input
            aria-label="Authorization code"
            autoComplete="off"
            spellCheck={false}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder="Authorization code"
          />
        </>
      ) : start.error ? (
        <div className="truncate text-destructive" title={start.error.message}>
          {start.error.message}
        </div>
      ) : null}
      {finish.error ? (
        <div className="truncate text-destructive" title={finish.error.message}>
          {finish.error.message}
        </div>
      ) : null}
      <div className="flex justify-end gap-1">
        <Button type="button" size="sm" variant="ghost" onClick={props.close}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={!loginId || !code.trim() || finish.isPending}>
          {finish.isPending ? <Spinner className="size-3.5" /> : null}
          Add
        </Button>
      </div>
    </form>
  );
}
