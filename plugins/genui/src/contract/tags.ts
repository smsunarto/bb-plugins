// What makes each cached read out of date: the app's reads carry these tags,
// and the server names them once the data behind them changed. Every open
// window then reads again. A read without tags changes only when it is asked again.

/** What the open blocks of a thread share with the agent. */
export const selectionsTag = (threadId: string) => `selections:${threadId}`;
/** What Changes and Commits in one block of a reply keep showing. */
export const keptTag = (threadId: string, blockKey: string) => `kept:${threadId}:${blockKey}`;
/** The Usage page's numbers, and how far their count is. */
export const USAGE_TAG = "usage";

const keptTags = (input: { threadId: string; blockKey: string | null }) =>
  input.blockKey === null ? [] : [keptTag(input.threadId, input.blockKey)];

export const readTags = {
  read_selections: ({ threadId }: { threadId: string }) => [selectionsTag(threadId)],
  project_changes: keptTags,
  project_commits: keptTags,
  usage_stats: () => [USAGE_TAG],
};
