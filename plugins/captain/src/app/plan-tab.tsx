/**
 * A plan ask's whole text beside the thread it waits in. The banner keeps the answers; where the
 * tab covers the thread, as on a phone, it carries them itself.
 */
import {
  experimental_useTabVisible as useTabVisible,
  type ExperimentalThreadTabProps,
  type JsonValue,
} from "@get-bb/plugin-sdk/app";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import { useMemo, useState } from "react";
import { age, isSending, type AskItem } from "../contract/queue.ts";
import {
  DismissButton,
  DismissRefusalBar,
  ErrorAlert,
  StillSkeleton,
  TapButton,
  useDismiss,
} from "./banner-dismiss.tsx";
import { PROSE, SMALL_BOX } from "./banner-tokens.ts";
import { bannerTitle, isPlanAsk, keepFocusIn, sendingText, useNow } from "./item-controls.tsx";
import { ItemText, LoadingShimmer } from "./item-text.tsx";
import { LoadingStatus, useSettled } from "./loading.tsx";
import { PlanAnswers, useItemUi } from "./open-item.tsx";
import { planAskId } from "./plan-tab-id.ts";
import { useCaptainQuery } from "./rpc-hooks.ts";

export function PlanTab({
  threadId,
  params,
}: ExperimentalThreadTabProps & { params: JsonValue | null }) {
  const visible = useTabVisible();
  const input = useMemo(() => ({ captainId: threadId }), [threadId]);
  const asks = useSettled(visible)(useCaptainQuery("asks", input, visible));
  const askId = planAskId(params);
  const live = asks.data?.items.find(
    (item): item is AskItem & { askKind: "plan" } =>
      isPlanAsk(item) && (askId === null || item.id === askId),
  );
  // An answered plan leaves the list; keep it on the page of someone still reading it.
  const [last, setLast] = useState(live);
  if (live !== undefined && live !== last) setLast(live);
  const plan = live ?? last;
  return (
    <div
      data-bb-plugin="captain"
      data-bb-plugin-scope-captain=""
      data-testid="captain-plan-tab"
      // A page to read has room for larger images than a banner.
      className="@container flex h-full min-h-0 min-w-0 flex-col text-sm [--captain-page-image-max:28rem]"
    >
      <LoadingStatus
        busy={visible && plan === undefined && asks.data === undefined && asks.error === null}
        label="Loading the plan…"
      />
      {plan !== undefined ? (
        <Plan
          captainId={threadId}
          item={plan}
          listed={live !== undefined}
          refetch={() => void asks.refetch()}
        />
      ) : asks.data !== undefined ? (
        <EmptyState message="This plan no longer waits for you." className="m-4" />
      ) : asks.error !== null ? (
        <div className="flex flex-col items-start gap-2 p-4">
          <ErrorAlert role="alert">Couldn’t load the plan: {asks.error.message}</ErrorAlert>
          <TapButton
            variant="outline"
            disabled={asks.isFetching}
            onClick={() => void asks.refetch()}
          >
            {asks.isFetching ? "Retrying…" : "Retry"}
          </TapButton>
        </div>
      ) : (
        <div aria-busy className="flex flex-col gap-3 p-6 @max-md:p-4">
          <StillSkeleton className="h-5 w-2/3" />
          <StillSkeleton className="h-4 w-full" />
          <StillSkeleton className="h-4 w-5/6" />
        </div>
      )}
    </div>
  );
}

const noop = () => {};

/** What became of a plan that no longer waits, as far as this page knows. */
function closedState(item: AskItem, listed: boolean, dismissed: boolean): string {
  if (dismissed) return "Dismissed";
  // It left the queue unanswered here, so it was closed or replaced from somewhere else.
  if (!isSending(item)) return "No longer waiting";
  return listed ? sendingText(item.answer) : "Answered";
}

/** `listed`: it is still in the queue, open or with its answer on the way. */
function Plan(props: { captainId: string; item: AskItem; listed: boolean; refetch: () => void }) {
  const { captainId, item, listed, refetch } = props;
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const covers = useIsCompactViewport();
  const now = useNow([]);
  const state = useItemUi(item.key);
  const { dismiss, isDismissed, refused } = useDismiss(captainId, [item], {
    labelOf: bannerTitle,
    refetch,
  });
  const dismissed = isDismissed(item.key);
  const open = listed && !isSending(item) && !dismissed;
  const refusals = refused.filter(({ key }) => key === item.key);
  const answers = covers && open;
  return (
    <>
      <div
        ref={setRoot}
        tabIndex={-1}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-5 outline-none [scrollbar-width:none] @max-md:px-4 [&::-webkit-scrollbar]:hidden"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <h2
            title={item.text}
            className="m-0 min-w-0 flex-1 truncate text-base font-semibold tracking-tight text-foreground"
          >
            {item.text}
          </h2>
          {answers ? (
            <DismissButton
              of={item.task ?? item.text}
              className={cn(SMALL_BOX, "h-6 -me-2.5")}
              onDismiss={() => {
                keepFocusIn(root);
                void dismiss(item);
              }}
            />
          ) : null}
        </div>
        <div className="flex min-w-0 items-center gap-3 pt-0.5 pb-4 text-xs text-muted-foreground">
          {item.task === null ? null : (
            <span className="min-w-0 truncate font-mono text-2xs" title={item.task}>
              {item.task}
            </span>
          )}
          <span className="shrink-0 tabular-nums">
            {open ? `${age(now, item.since)} ago` : closedState(item, listed, dismissed)}
          </span>
        </div>
        <div data-captain-prose="">
          <LoadingShimmer value>
            <ItemText captainId={captainId} content={item.detail} className={PROSE} />
          </LoadingShimmer>
        </div>
      </div>
      {covers ? <DismissRefusalBar refused={refusals} /> : null}
      {answers ? (
        <PlanAnswers
          {...{ captainId, item, now, root, state }}
          taskUrlOf={() => undefined}
          onSeen={noop}
          onAnswered={noop}
          focusReturnRef={noop}
          className={cn(
            surface.divider,
            "bg-popover px-4 pt-3 pb-[max(0.75rem,var(--bb-safe-area-bottom,env(safe-area-inset-bottom)))]",
          )}
        />
      ) : null}
    </>
  );
}
