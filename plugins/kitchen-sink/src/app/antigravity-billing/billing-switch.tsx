import type { ExperimentalSidebarFooterDisclosureProps } from "@get-bb/plugin-sdk/app";
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@bb-plugins/ui/button";
import { Input } from "@bb-plugins/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@bb-plugins/ui/item";
import { Separator } from "@bb-plugins/ui/separator";
import { Spinner } from "@bb-plugins/ui/spinner";
import type { AntigravityBilling } from "../../shared/antigravity-billing.ts";
import { queryClient } from "../query.ts";
import { CloudSpend } from "./cloud-spend.tsx";
import { queryKey, useRpcMutation, useRpcQuery } from "../rpc.ts";

const STATE_KEY = queryKey("antigravityBilling", {});
const store = (result: AntigravityBilling) => queryClient.setQueryData(STATE_KEY, result);

/** One choice: a saved Google account on the plan, the plan as signed in, or Google Cloud. */
type Choice = {
  key: string;
  title: string;
  description: string;
  input: { mode: "plan" | "cloud"; account?: string };
  checked(state: AntigravityBilling): boolean;
};

function choices(state: AntigravityBilling | undefined): Choice[] {
  const accounts = state?.accounts;
  const plan: Choice[] =
    accounts?.supported && accounts.list.length > 0
      ? accounts.list.map(({ email, plan }) => ({
          key: `plan:${email}`,
          title: email,
          description: plan ?? "Google AI plan",
          input: { mode: "plan", account: email },
          checked: (s) => s.mode === "plan" && s.accounts.active === email,
        }))
      : [
          {
            key: "plan",
            title: "Google AI plan",
            description: "Antigravity subscription quota",
            input: { mode: "plan" },
            checked: (s) => s.mode === "plan",
          },
        ];
  return [
    ...plan,
    {
      key: "cloud",
      title: "Google Cloud",
      description: state?.quotaProject
        ? `Bills ${state.quotaProject}`
        : "Bills the gcloud ADC project",
      input: { mode: "cloud" },
      checked: (s) => s.mode === "cloud",
    },
  ];
}

/** Sidebar-footer disclosure: pick the Google account or project new Antigravity sessions use. */
export function AntigravityBillingSwitch(_props: ExperimentalSidebarFooterDisclosureProps) {
  return (
    <QueryClientProvider client={queryClient}>
      <BillingSwitch />
    </QueryClientProvider>
  );
}

function BillingSwitch() {
  const state = useRpcQuery("antigravityBilling", {}, { staleTime: 10_000 });
  const save = useRpcMutation("setAntigravityBilling", { onSuccess: store });
  const [adding, setAdding] = useState(false);
  const pendingKey = save.isPending
    ? `${save.variables?.mode}${save.variables?.account ? `:${save.variables.account}` : ""}`
    : null;

  return (
    <div className="flex w-full flex-col gap-1 p-1">
      <div className="truncate px-2 pt-1 text-xs font-medium text-muted-foreground">
        Antigravity
      </div>
      <fieldset
        aria-label="Antigravity account"
        className="m-0 flex min-w-0 flex-col gap-0.5 border-0 p-0"
      >
        {choices(state.data).map((choice) => {
          const checked = state.data ? choice.checked(state.data) : false;
          return (
            <Item key={choice.key} asChild size="row">
              <button
                type="button"
                aria-pressed={checked}
                disabled={state.data === undefined || save.isPending}
                onClick={() => {
                  if (!checked) save.mutate(choice.input);
                }}
              >
                <ItemContent>
                  <ItemTitle className="truncate text-foreground" title={choice.title}>
                    {choice.title}
                  </ItemTitle>
                  <ItemDescription className="truncate">{choice.description}</ItemDescription>
                </ItemContent>
                <ItemActions className="size-4 justify-center">
                  {pendingKey === choice.key ? (
                    <Spinner className="size-3.5" />
                  ) : checked ? (
                    <Icon name="Check" className="size-4" aria-hidden />
                  ) : null}
                </ItemActions>
              </button>
            </Item>
          );
        })}
        {state.data?.accounts.supported && !adding ? (
          <Item asChild size="row">
            <button type="button" disabled={save.isPending} onClick={() => setAdding(true)}>
              <ItemContent>
                <ItemTitle className="text-muted-foreground">Add Google account</ItemTitle>
              </ItemContent>
              <ItemActions className="size-4 justify-center">
                <Icon name="Plus" className="size-4" aria-hidden />
              </ItemActions>
            </button>
          </Item>
        ) : null}
      </fieldset>
      {adding ? <AddAccount close={() => setAdding(false)} /> : null}
      <Status
        loadError={state.data === undefined ? state.error : null}
        saveError={save.error}
        retry={() => void state.refetch()}
      />
      <Separator className="my-0.5" />
      <CloudSpend />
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
    },
  );
  const cancel = useRpcMutation("cancelAntigravityLogin");
  const finish = useRpcMutation("finishAntigravityLogin", {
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
  const loginId = start.data?.loginId;
  const close = () => {
    if (loginId && !finish.isSuccess) cancel.mutate({ loginId });
    props.close();
  };

  return (
    <form
      aria-label="Add Google account"
      className="flex min-w-0 flex-col gap-1.5 rounded-md bg-muted/40 p-2 text-xs"
      onSubmit={(event) => {
        event.preventDefault();
        if (loginId && code.trim()) finish.mutate({ loginId, code: code.trim() });
      }}
    >
      {start.data ? (
        <>
          <Button asChild size="sm" variant="secondary">
            <a href={start.data.url} target="_blank" rel="noopener noreferrer">
              Sign in with Google
            </a>
          </Button>
          <div className="text-muted-foreground">Then paste the code Google shows:</div>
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
      ) : (
        <div className="flex items-center gap-2 text-muted-foreground">
          <Spinner className="size-3.5" /> Starting Google sign-in…
        </div>
      )}
      {finish.error ? (
        <div className="truncate text-destructive" title={finish.error.message}>
          {finish.error.message}
        </div>
      ) : null}
      <div className="flex justify-end gap-1">
        <Button type="button" size="sm" variant="ghost" onClick={close}>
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

function Status(props: { loadError: Error | null; saveError: Error | null; retry(): void }) {
  if (props.loadError) {
    return (
      <div className="flex items-center gap-2 px-2 pb-1 text-xs text-destructive">
        <span className="min-w-0 flex-1 truncate">Couldn't read the Antigravity account</span>
        <Button size="sm" variant="ghost" onClick={props.retry}>
          Retry
        </Button>
      </div>
    );
  }
  if (props.saveError) {
    return (
      <div className="truncate px-2 pb-1 text-xs text-destructive" title={props.saveError.message}>
        Couldn't switch: {props.saveError.message}
      </div>
    );
  }
  return (
    <div className="truncate px-2 pb-1 text-xs text-muted-foreground">Applies to new sessions</div>
  );
}
