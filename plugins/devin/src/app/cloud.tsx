import { useEffect, useState, type ReactNode } from "react";
import {
  experimental_useRpcQuery as useRead,
  experimental_useRpcMutation as useWrite,
  UrlLink,
  useBbNavigate,
  useComposer,
  useRealtimeConnectionState,
  type PluginRpcResult,
} from "@get-bb/plugin-sdk/app";
import { Toggle } from "@bb-plugins/ui/toggle";
import { Button } from "@bb-plugins/ui/button";
import { Badge } from "@bb-plugins/ui/badge";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { toast } from "sonner";
import { cloudContract as contract, CLOUD_PROVIDER_ID } from "../shared/cloud.ts";
import { DEVIN_PROVIDER_ID, cloudSessionView } from "../shared/devin.ts";

export const CLOUD_PILL =
  "h-6 shrink-0 gap-1 rounded-full px-2 text-xs max-md:h-11 pointer-coarse:h-11 max-md:px-3 pointer-coarse:px-3";
export const HIT =
  "shrink-0 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11";

export function useCloudStatus() {
  return useRead({ contract, method: "cloudStatus", input: null });
}

export function useSyncedSession(threadId: string) {
  return useRead({ contract, method: "synchronized", input: { threadId } });
}

type StatusRead = ReturnType<typeof useCloudStatus>;
type SessionRead = ReturnType<typeof useSyncedSession>;
type Session = NonNullable<PluginRpcResult<typeof contract.synchronized>>;
type Reads = { status: StatusRead; session?: SessionRead };

/** A failed read needs a direct retry, even when the first read never
 * acquired its invalidation tag. Only ask Devin to sync on a remote issue. */
function Recovery({ status, session }: Reads) {
  const navigate = useBbNavigate();
  const refresh = useWrite({ contract, method: "refreshCloud" });
  const failed = status.error || session?.error;
  if (!failed && status.data?.configured === false) {
    return (
      <Button
        type="button"
        className={HIT}
        size="xs"
        variant="link"
        onClick={() => navigate.experimental_toSettings()}
      >
        Settings
      </Button>
    );
  }
  const retryStatus = !failed || !!status.error;
  const retrySession = !failed || !!session?.error;
  const busy =
    refresh.isPending ||
    (retryStatus && status.isFetching) ||
    (retrySession && session?.isFetching);
  async function retry() {
    try {
      if (!failed) await refresh.mutate(null);
      await Promise.all([retryStatus && status.refetch(), retrySession && session?.refetch()]);
    } catch {
      toast.error("Couldn’t refresh Devin Cloud");
    }
  }
  return (
    <Button
      type="button"
      className={HIT}
      size="xs"
      variant="ghost"
      disabled={busy}
      onClick={() => void retry()}
    >
      {busy ? "Syncing…" : "Retry"}
    </Button>
  );
}

function MissingRead({ status, session }: Reads) {
  const failed = (status.error && !status.isFetching) || (session?.error && !session.isFetching);
  if (!failed) {
    return (
      <Skeleton
        className="h-6 w-full max-md:h-11 pointer-coarse:h-11"
        aria-label="Loading Devin Cloud status"
      />
    );
  }
  return (
    <>
      <span className="min-w-0 truncate" role="alert" title="Couldn’t check Devin Cloud status">
        Couldn’t check Devin Cloud status
      </span>
      <Recovery status={status} session={session} />
    </>
  );
}

function DraftStatus({ status }: { status: StatusRead }) {
  const connected = useRealtimeConnectionState() === "connected";
  const data = status.data;
  if (!data) return <MissingRead status={status} />;
  const stale = !connected || status.error !== null;
  const retry = stale || !data.online || data.partial || !!data.issue;
  const label = stale ? "Cloud status out of date" : draftLabel(data);
  return (
    <>
      <output title={label} className="min-w-0 truncate">
        {label}
      </output>
      {retry && <Recovery status={status} />}
    </>
  );
}

function draftLabel(data: PluginRpcResult<typeof contract.cloudStatus>) {
  if (!data.configured) return "Connect Devin Cloud";
  if (data.partial && data.online) return "Partial sync";
  if (data.issue) return data.issue;
  return data.online ? "Devin Cloud online" : "Devin Cloud offline";
}

export function DraftCloud({
  logo,
  selected,
  status,
}: {
  logo: ReactNode;
  selected: boolean;
  status: StatusRead;
}) {
  const composer = useComposer();
  const [pending, setPending] = useState(false);
  const [failedTarget, setFailedTarget] = useState<string | null>(null);
  const busy = composer.isSubmitting || pending;
  const target = selected ? DEVIN_PROVIDER_ID : CLOUD_PROVIDER_ID;
  async function toggle() {
    if (busy) return;
    setPending(true);
    setFailedTarget(null);
    try {
      const pick = await composer.setSelection({ providerId: target });
      // BB may resolve with the original selection if it cannot offer this provider.
      if (pick.providerId !== target) setFailedTarget(target);
      else composer.focus();
    } catch {
      setFailedTarget(target);
    } finally {
      setPending(false);
    }
  }
  return (
    <div
      className="mb-2 flex min-w-0 items-center gap-2 text-xs text-muted-foreground"
      data-devin-cloud-draft=""
    >
      <Toggle
        pressed={selected}
        size="sm"
        variant="outline"
        disabled={busy}
        aria-busy={pending}
        className={CLOUD_PILL}
        onPressedChange={() => void toggle()}
      >
        {logo}
        Cloud
      </Toggle>
      {failedTarget === target ? (
        <span
          className="min-w-0 truncate text-destructive"
          role="alert"
          title="Couldn’t change the execution target"
        >
          Couldn’t change the execution target
        </span>
      ) : selected ? (
        <DraftStatus status={status} />
      ) : null}
    </div>
  );
}

function stateLabel(session: Session) {
  if (session.access === "assigned-away") return "Reassigned";
  if (session.access === "unverified") return "Access unverified";
  if (session.archived) return "Archived";
  const text = session.state.replaceAll("_", " ").trim();
  return text.charAt(0).toUpperCase() + text.slice(1) || "Unknown";
}

function SessionHeader({ data, logo }: { data: Session; logo: ReactNode }) {
  const { url } = cloudSessionView(data.sessionId);
  const repo = data.repos.join(", ") || "Devin Cloud";
  const state = stateLabel(data);
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {logo}
      <span className="min-w-0 flex-1 truncate font-medium" title={repo}>
        {repo}
      </span>
      <Badge variant="secondary" className="min-w-0 max-w-32" title={state}>
        {state}
      </Badge>
      <Button asChild className={HIT} size="xs" variant="link">
        <UrlLink href={url} title={url}>
          Open in Devin
        </UrlLink>
      </Button>
    </div>
  );
}

function SessionHealth({
  status,
  session,
  data,
}: {
  status: StatusRead;
  session: SessionRead;
  data: Session;
}) {
  const connected = useRealtimeConnectionState() === "connected";
  const cloud = status.data;
  if (!cloud) {
    return (
      <div className="flex min-w-0 items-center gap-2">
        <MissingRead status={status} session={session} />
      </div>
    );
  }
  const retained = data.access === "assigned-away";
  const stale = !connected || !!status.error || !!session.error || !!data.issue || !cloud.online;
  const partial = cloud.partial || data.incomplete;
  const retry = !retained && (stale || partial || !!cloud.issue || data.access === "unverified");
  const labels = sessionLabels(data, cloud, stale);
  const issue = retained ? null : (data.issue ?? cloud.issue);
  return (
    <div className="flex min-w-0 items-center gap-1">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 text-muted-foreground">
        <output className="flex min-w-0 flex-wrap gap-x-2 gap-y-0.5">
          {labels.map((label) => (
            <span className="min-w-0 truncate" key={label} title={label}>
              {label}
            </span>
          ))}
        </output>
        {issue && (
          <span className="truncate" title={issue}>
            {issue}
          </span>
        )}
      </div>
      {retry && <Recovery status={status} session={session} />}
    </div>
  );
}

function sessionLabels(
  data: Session,
  cloud: PluginRpcResult<typeof contract.cloudStatus>,
  stale: boolean,
) {
  const labels: string[] = [];
  if (data.access === "assigned-away") {
    labels.push("Saved history only");
  } else {
    if (!cloud.configured) labels.push("Setup required");
    else if (!cloud.online && (cloud.lastSync > 0 || !cloud.issue)) labels.push("Offline");
    if (stale) labels.push("Stale");
    else labels.push("Online");
    if (data.readOnly || data.access === "unverified") labels.push("Read only");
    if (cloud.partial) labels.push("Partial sync");
    if (data.background > 0)
      labels.push(
        data.background + (data.background === 1 ? " background task" : " background tasks"),
      );
  }
  if (data.incomplete) labels.push("Partial history");
  if (
    data.syncedAt > 0 &&
    (stale || data.incomplete || cloud.partial || data.access !== "eligible")
  ) {
    labels.push("Last sync " + new Date(data.syncedAt).toLocaleString());
  }
  return labels;
}

function DeliveryWarning({ threadId }: { threadId: string }) {
  const acknowledge = useWrite({ contract, method: "acknowledgeDelivery" });
  return (
    <div className="flex min-w-0 items-center gap-2">
      <p className="min-w-0 flex-1">Delivery is uncertain. Check Devin before sending again.</p>
      <Button
        type="button"
        className={HIT}
        size="xs"
        variant="outline"
        disabled={acknowledge.isPending}
        onClick={() =>
          void acknowledge
            .mutate({ threadId })
            .catch(() => toast.error("Couldn’t update delivery status"))
        }
      >
        Checked
      </Button>
    </div>
  );
}

export function SyncedBanner({ threadId, logo }: { threadId: string; logo: ReactNode }) {
  const status = useCloudStatus();
  const session = useSyncedSession(threadId);
  const data = session.data;
  const { selection, setInputLock } = useComposer();
  const locked =
    selection?.providerId === CLOUD_PROVIDER_ID &&
    (data?.deliveryUncertain ||
      data?.readOnly ||
      data?.access === "assigned-away" ||
      data?.access === "revoked");
  useEffect(() => {
    if (!locked) return;
    setInputLock(true);
    return () => setInputLock(false);
  }, [locked, setInputLock]);
  if (data === undefined || (!status.data && !data)) {
    return (
      <div className="flex min-w-0 items-center gap-2 px-2 py-1 text-xs">
        <MissingRead status={status} session={session} />
      </div>
    );
  }
  if (!data || data.access === "revoked") {
    const message = status.data?.issue ?? "Devin Cloud session unavailable";
    return (
      <div className="flex min-w-0 items-center gap-2 px-2 py-1 text-xs">
        <span className="min-w-0 truncate" role="alert" title={message}>
          {message}
        </span>
        <Recovery status={status} session={session} />
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-1 px-2 py-1 text-xs" data-devin-cloud-session="">
      <SessionHeader data={data} logo={logo} />
      <SessionHealth status={status} session={session} data={data} />
      {data.prs.length > 0 && (
        <div className="flex max-h-24 min-w-0 flex-col overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {[...new Set(data.prs)].map((pr) => (
            <Button
              asChild
              key={pr}
              className={`${HIT} w-full min-w-0 justify-start`}
              size="xs"
              variant="link"
            >
              <UrlLink href={pr} title={pr}>
                <span className="min-w-0 truncate">{pr}</span>
              </UrlLink>
            </Button>
          ))}
        </div>
      )}
      {data.deliveryUncertain && data.access !== "assigned-away" && (
        <DeliveryWarning threadId={threadId} />
      )}
    </div>
  );
}
