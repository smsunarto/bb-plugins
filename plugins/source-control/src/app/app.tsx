import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { ChangesTab } from "./changes-tab.tsx";
import { ChangeDirective } from "./chat-card.tsx";
import { DIRECTIVE_ID } from "../core/directive.ts";
import { LANDED_DIRECTIVE, LEGACY_LANDED_DIRECTIVE } from "../core/watch.ts";
import { LandedDirective } from "./landed-card.tsx";
import { PrWatchBanner } from "./pr-watch-banner.tsx";
import { LEGACY_REVIEW_DIRECTIVE, LegacyReviewDirective } from "./legacy-card.tsx";
import { StripAction, StripSummary, useStripVisible } from "./composer-strip.tsx";
import { ReviewPanel, ReviewSidebar, useReviewBadge, useReviewTitle } from "./review-entry.tsx";
import { ReviewTab } from "./review-tab.tsx";
import { DETAILS_TAB, DetailsTab } from "./page/details.tsx";
import { PatchFileOpener } from "./patch-file-opener.tsx";
import { mountPullRequestLinks } from "./pr-links.ts";
import { headerActionItem, useHeaderActionData } from "./thread-info.tsx";

export default definePluginApp((app) => {
  // The thread's Change, in its Source Control tab. Shown for threads with an environment; the tab
  // reads only while it is the visible tab.
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "fixed",
    id: "changes",
    title: "Source Control",
    icon: "GitBranch",
    component: ChangesTab,
    layout: "flush",
    useVisible: ({ environment }) => environment !== null,
  });
  // A Change's review beside the thread, one tab per Change, opened by its cards' Open review.
  app.slots.experimental_tab({
    context: { kind: "thread" },
    availability: "action",
    id: "review",
    title: "Review",
    icon: "GitPullRequest",
    component: ReviewTab,
    layout: "flush",
  });
  // The Change's status in the header of a thread that has a checkout, opening the tab; nothing otherwise.
  app.slots.experimental_threadAction({
    id: "open",
    title: "Source Control",
    icon: "GitBranch",
    group: "workspace",
    order: 10,
    placement: "header",
    useData: useHeaderActionData,
    item: headerActionItem,
  });
  // bb has no hook for a link click in a message or another plugin's UI: this takes a plain click
  // on a pull request link and opens its review beside the thread in view.
  app.contentScripts.register({
    id: "pr-links",
    mount: ({ signal }) => mountPullRequestLinks(document, signal),
  });
  // A card above the composer of a thread whose agent watches pull requests: their checks, and
  // Unwatch. Mounted for every thread composer, so a thread with no watch reads one stored row.
  app.composer.customize({
    id: "pr-watch",
    scopes: ["thread"],
    banners: [{ id: "pr-watch", component: PrWatchBanner }],
  });
  // The Change in one line above the composer, for threads that have one.
  app.slots.experimental_threadContextSegment({
    id: "change",
    title: "Source Control",
    group: "2_pullRequest",
    order: 20,
    summary: StripSummary,
    action: StripAction,
    useVisible: useStripVisible,
  });
  // The Change card an agent puts in its reply: `::source-control{key="…" revision="…"}`.
  // Drawn only where a message has the directive.
  app.slots.messageDirective({ id: DIRECTIVE_ID, component: ChangeDirective });
  // What a thread landed: `::source-control-landed{prs="…" commits="…" account="…"}`.
  app.slots.messageDirective({ id: LANDED_DIRECTIVE, component: LandedDirective });
  // Cards the retired Code Review plugin left in old threads. A directive id has one owner and
  // bb fails both registrations on a clash, so this commit assumes Code Review is disabled.
  // Rolling back means running Source Control from the commit before this one.
  app.slots.messageDirective({ id: LEGACY_REVIEW_DIRECTIVE, component: LegacyReviewDirective });
  app.slots.messageDirective({ id: LEGACY_LANDED_DIRECTIVE, component: LandedDirective });
  // The review page, with the Changes nav as its sidebar.
  app.slots.navPanel({
    id: "source-control",
    title: "Source Control",
    path: "source-control",
    icon: "GitPullRequest",
    component: ReviewPanel,
    experimental_sidebar: ReviewSidebar,
    experimental_useBadge: useReviewBadge,
    experimental_usePageTitle: useReviewTitle,
  });
  // The open Change's stack, checks and review, in bb's own right sidebar beside that page. A
  // visibility hook would drop the tab for a render at each move, so with no Change it says so.
  app.slots.experimental_tab({
    ...DETAILS_TAB,
    title: "Checks and review",
    icon: "ListTodo",
    component: DetailsTab,
    layout: "flush",
  });
  // .patch and .diff files open as the Files view draws a Change.
  app.slots.fileOpener({
    id: "patch",
    title: "Diff view",
    extensions: ["patch", "diff"],
    component: PatchFileOpener,
  });
});
