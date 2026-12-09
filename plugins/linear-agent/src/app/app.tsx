import { definePluginApp, experimental_THREAD_INFO_ROW_GROUPS } from "@get-bb/plugin-sdk/app";
import { LinkedIssueRow, LinkedIssueSummary, useLinkedIssueVisible } from "./linked-issue.tsx";

export default definePluginApp((app) => {
  // The thread's Linear issue, for threads that are a Linear session: a row
  // of the thread context card, or a segment above the composer where bb
  // shows no card. `useVisible` leaves the segment out of other threads.
  app.slots.experimental_threadContextItem({
    id: "linked-issue",
    title: "Linear issue",
    group: experimental_THREAD_INFO_ROW_GROUPS.pullRequest,
    order: 50,
    banner: { summary: LinkedIssueSummary, useVisible: useLinkedIssueVisible },
    card: { row: LinkedIssueRow },
  });
});
