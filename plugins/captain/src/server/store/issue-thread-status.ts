const ACTIVE_ISSUE_THREAD_STATUSES: readonly string[] = [
  "starting",
  "working",
  "idle",
  "errored",
  "blocked",
];

export const activeIssueThreadSql = `live_status IS NULL OR live_status IN (${ACTIVE_ISSUE_THREAD_STATUSES.map((s) => `'${s}'`).join(",")})`;
