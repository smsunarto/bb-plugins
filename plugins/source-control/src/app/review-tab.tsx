/**
 * The thread side panel's Review tab: one Change's review beside the thread,
 * opened by `useOpenReview`. Moving inside it keeps its place per thread
 * rather than in a route, so the thread stays where it is; a link to another
 * Change, such as a Stack row, opens that Change's own tab.
 */
import {
  experimental_useAppPanel as useAppPanel,
  experimental_useTabVisible as useTabVisible,
  type ExperimentalThreadActionTabProps,
} from "@get-bb/plugin-sdk/app";
import { useMemo, useState } from "react";
import type { ChangeKey } from "../core/ids.ts";
import { prKey } from "../core/watch.ts";
import { Button } from "@bb-plugins/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader } from "@bb-plugins/ui/empty";
import { reviewTabParams, setTabPlace, useOpenReview, useTabPlace } from "./open-review.ts";
import { RevealRequestContext, ReviewHostContext, type ReviewHost } from "./page/hooks.ts";
import { PanelReview } from "./page/review-page.tsx";
import { SOURCE_CONTROL_TAB } from "./thread-info.tsx";
import { pullRequestTabParams } from "./open-pull-request.tsx";
import { PullRequestTab } from "./pull-request-tab.tsx";
import { SurfaceActive, useSurfaceActive } from "./surface-active.ts";
import { SourceControlTooltips } from "./ui.tsx";

export function ReviewTab({ threadId, params }: ExperimentalThreadActionTabProps) {
  const visible = useTabVisible();
  const active = useSurfaceActive(visible);
  const [activated, setActivated] = useState(visible);
  if (visible && !activated) setActivated(true);
  const pullRequest = pullRequestTabParams(params);
  if (pullRequest)
    return (
      <SourceControlTooltips>
        <SurfaceActive.Provider value={active}>
          <PullRequestTab
            key={prKey(pullRequest.ref)}
            threadId={threadId}
            pr={pullRequest.ref}
            visible={visible}
          />
        </SurfaceActive.Provider>
      </SourceControlTooltips>
    );
  const parsed = reviewTabParams(params);
  if (!parsed) return <NoChange />;
  if (!activated) return null;
  return (
    <SourceControlTooltips>
      <SurfaceActive.Provider value={active}>
        <ChangeReview threadId={threadId} changeKey={parsed.key} />
      </SurfaceActive.Provider>
    </SourceControlTooltips>
  );
}

function ChangeReview({ threadId, changeKey }: { threadId: string; changeKey: ChangeKey }) {
  const { location, request } = useTabPlace(threadId, changeKey);
  const openReview = useOpenReview(threadId);
  const host = useMemo<ReviewHost>(
    () => ({
      go: (target, options) => {
        if (target.key === location.key || options?.inPlace) {
          setTabPlace(threadId, changeKey, target);
          return;
        }
        openReview(target);
      },
      threadId,
    }),
    [threadId, changeKey, location.key, openReview],
  );
  return (
    <ReviewHostContext.Provider value={host}>
      <RevealRequestContext.Provider value={request}>
        <PanelReview location={location} />
      </RevealRequestContext.Provider>
    </ReviewHostContext.Provider>
  );
}

/** Opened from the panel's launcher, with no Change named: point at where reviews start. */
function NoChange() {
  const panel = useAppPanel();
  return (
    <Empty
      size="sm"
      data-bb-plugin="source-control"
      data-testid="sc-review-tab-empty"
      className="h-full"
    >
      <EmptyHeader>
        <EmptyDescription>
          Open a change's review from its card in the chat or from the Source Control tab.
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          size="sm"
          variant="outline"
          className="pointer-coarse:h-11"
          onClick={() => panel.openTab({ tab: SOURCE_CONTROL_TAB })}
        >
          Open Source Control
        </Button>
      </EmptyContent>
    </Empty>
  );
}
