import type { ReactNode } from "react";
import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import type { GoogleCloudSpend } from "../../shared/google-cloud-spend.ts";
import { queryClient } from "../query.ts";
import { queryKey, useRpcMutation, useRpcQuery } from "../rpc.ts";

const SPEND_KEY = queryKey("googleCloudSpend", {});
type Ready = Extract<GoogleCloudSpend, { status: "ok" }>;

function money(amount: number, currency: string | null): string {
  if (!currency) return amount.toFixed(2);
  return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount);
}

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });

function billedThroughLabel(iso: string): string {
  const at = new Date(iso);
  const sameDay = at.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(
    undefined,
    sameDay ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" },
  ).format(at);
}

/** This month's Google Cloud spend for the ADC project, read from the Cloud Billing export. */
export function CloudSpend() {
  const spend = useRpcQuery("googleCloudSpend", {}, { staleTime: 5 * 60_000 });
  const refresh = useRpcMutation("googleCloudSpend", {
    // A read already on its way would put older numbers back.
    onMutate: () => void queryClient.cancelQueries({ queryKey: SPEND_KEY }),
    // Numbers already shown outlast a refresh that failed.
    onSuccess: (result) =>
      queryClient.setQueryData(SPEND_KEY, (shown: GoogleCloudSpend | undefined) =>
        result.status === "error" && shown?.status === "ok" ? shown : result,
      ),
  });
  const busy = spend.isFetching || refresh.isPending;
  // A retry after a failed first read has nothing to show yet either.
  const data = busy && spend.data?.status === "error" ? undefined : spend.data;
  const failed = !busy && (refresh.isError || spend.isError || refresh.data?.status === "error");

  return (
    <section aria-label="Google Cloud spend" className="flex min-w-0 flex-col gap-0.5 pb-1">
      <div className="flex min-w-0 items-center gap-1 pl-2 max-md:min-h-11 pointer-coarse:min-h-11">
        <div className="min-w-0 flex-1 truncate text-xs font-medium text-muted-foreground">
          {data?.status === "ok" ? `Spend · ${data.project}` : "Google Cloud spend"}
        </div>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Refresh spend"
          disabled={busy}
          onClick={() => refresh.mutate({ refresh: true })}
        >
          {busy ? (
            <Spinner className="size-3.5" />
          ) : (
            <Icon name="RotateCcw" className="size-3.5" aria-hidden />
          )}
        </Button>
      </div>
      {data === undefined ? (
        failed ? (
          <Note tone="error">Couldn't load spend</Note>
        ) : (
          <output aria-label="Loading spend" className="flex flex-col gap-1 px-2">
            <Skeleton className="h-3.5" />
            <Skeleton className="h-3.5" />
          </output>
        )
      ) : data.status === "unconfigured" ? (
        <Note>
          {data.missing === "table"
            ? "Set the billing export table in Kitchen Sink settings"
            : "gcloud ADC names no quota project"}
        </Note>
      ) : data.status === "error" ? (
        <Note tone="error" title={data.message}>
          {data.message}
        </Note>
      ) : (
        <>
          <SpendRows data={data} />
          {failed ? <Note tone="error">Couldn't refresh spend</Note> : null}
        </>
      )}
    </section>
  );
}

function SpendRows({ data }: { data: Ready }) {
  const net = data.month.cost + data.month.credits;
  const tokens = data.unbilledTokens;
  return (
    <>
      <Row label="Today" value={money(data.today.cost, data.currency)} />
      <Row label="This month" value={money(data.month.cost, data.currency)} strong />
      {data.models.map((model) => (
        <Row
          key={model.name}
          label={model.name}
          value={money(model.month, data.currency)}
          muted
          indent
        />
      ))}
      {data.month.credits !== 0 ? (
        <Row label="After credits" value={money(Math.abs(net) < 0.005 ? 0 : net, data.currency)} />
      ) : null}
      <Note>
        {data.billedThrough
          ? `Billed through ${billedThroughLabel(data.billedThrough)}`
          : "No billed usage this month yet"}
      </Note>
      {tokens && tokens.input + tokens.output > 0 ? (
        <Note title="Vertex AI tokens used since then; the billing export prices them within a day">
          {`Not billed yet: ${compact.format(tokens.input)} in · ${compact.format(tokens.output)} out`}
        </Note>
      ) : null}
    </>
  );
}

function Row(props: {
  label: string;
  value: string;
  strong?: boolean;
  muted?: boolean;
  indent?: boolean;
}) {
  return (
    <div
      className={`flex min-w-0 items-baseline gap-2 pr-2 text-xs ${props.indent ? "pl-4" : "pl-2"} ${props.muted ? "text-muted-foreground" : "text-foreground"}`}
    >
      <span className="min-w-0 flex-1 truncate" title={props.label}>
        {props.label}
      </span>
      <span
        className={`shrink-0 whitespace-nowrap tabular-nums ${props.strong ? "font-medium" : ""}`}
      >
        {props.value}
      </span>
    </div>
  );
}

function Note(props: { children: ReactNode; tone?: "error"; title?: string }) {
  return (
    <div
      className={`truncate px-2 text-xs ${props.tone === "error" ? "text-destructive" : "text-muted-foreground"}`}
      title={props.title}
    >
      {props.children}
    </div>
  );
}
