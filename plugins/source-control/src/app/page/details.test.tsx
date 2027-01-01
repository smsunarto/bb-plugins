// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  makeBranch,
  makeChangeDetail,
  makeChangeFile,
  makeChangeReview,
  makeChangeRow,
  makeFilePatch,
  makeKey,
  makePullRequest,
  makeReviewItem,
  mapKeys,
} from "../../../test/builders.ts";
import {
  PageWithDetails,
  renderSourceControl,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../../test/review-harness.ts";
import type { PullRequest } from "../../core/change.ts";
import { reviewPath, type ChangeDetail } from "../../core/review.ts";
import { attentionChips, changeState, shipPath, type ChangeSummary } from "../../core/status.ts";

const toasts = vi.hoisted(() => [] as string[]);
vi.mock("sonner", () => {
  const record = (message: string) => void toasts.push(message);
  return { toast: { success: record, error: record } };
});

const KEY = makeKey("scott/forge-host");
const OTHER = makeKey("scott/other");
const HEAD = "c0ffee";

function detailOf(
  each: string,
  given: { pr?: Partial<PullRequest> | null; ahead?: number; uncommitted?: number } = {},
): Extract<ChangeDetail, { state: "change" }> {
  const key = each === KEY ? KEY : OTHER;
  const branch = key === KEY ? "scott/forge-host" : "scott/other";
  const pullRequest =
    given.pr === null
      ? null
      : makePullRequest({ number: key === KEY ? 482 : 483, isDraft: false, ...given.pr });
  const summary: ChangeSummary = {
    key,
    onGitHub: true,
    branch: makeBranch({
      name: branch,
      head: HEAD,
      ahead: given.ahead ?? 0,
      remote: given.pr === null ? null : { ref: `origin/${branch}`, name: branch },
      status: given.pr === null ? "unpushed" : given.ahead ? "ahead" : "pushed",
    }),
    pullRequest,
    uncommitted: given.uncommitted ?? 0,
    conflicted: false,
    findings: 0,
  };
  return makeChangeDetail({
    row: makeChangeRow({
      key,
      branch,
      title: pullRequest ? `Title of ${branch}` : branch,
      number: pullRequest?.number ?? null,
      url: pullRequest?.url ?? null,
      state: pullRequest ? "open" : "local",
      chips: attentionChips(summary),
    }),
    head: HEAD,
    files: 1,
    ship: shipPath(summary),
    status: changeState(summary),
    revision: { head: HEAD, base: "aaa111", source: { kind: "forge", number: 482 } },
  });
}

const item = makeReviewItem({
  id: "gh:1",
  title: "Why here?",
  anchor: { path: "src/a.ts", line: 1, startLine: null, side: "RIGHT", head: HEAD },
});

const handlers = (
  detail: (key: string) => ChangeDetail,
  extra: Partial<Handlers> = {},
): Partial<Handlers> => ({
  changeDetail: ({ keys }) => mapKeys(keys, detail),
  checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
  changeFiles: () => ({ ok: true as const, files: [makeChangeFile("src/a.ts")], more: false }),
  changePatches: () => ({ ok: true as const, value: { files: [makeFilePatch("src/a.ts", "")] } }),
  reviewForChange: ({ keys }) =>
    mapKeys(keys, (key) => makeChangeReview({ items: key === KEY ? [item] : [] })),
  askForChange: ({ keys }) => mapKeys(keys, { threadId: null }),
  ...extra,
});

function Page({ start }: { start: string }) {
  const [subPath] = useState(start);
  useLayoutEffect(() => {}, []);
  return <PageWithDetails subPath={subPath} />;
}

const page = (detail: (key: string) => ChangeDetail, extra?: Partial<Handlers>) =>
  renderSourceControl(Page, { start: reviewPath({ key: KEY }) }, handlers(detail, extra));

beforeEach(() => {
  resetReviewStores();
  toasts.length = 0;
});
afterEach(cleanup);

test("the header reads state, number, title; without a pull request it starts with the title and the state follows below", async () => {
  const slot = page((key) => detailOf(key));
  const title = await slot.findByTestId("sc-review-title");
  const state = slot.getByTestId("sc-review-state");
  const line = title.parentElement!;
  expect(line.textContent).toBe("#482Title of scott/forge-host");
  expect(state.compareDocumentPosition(line)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  expect(slot.queryByRole("button", { name: "Back to changes" })).toBeNull();
  expect(slot.queryByRole("button", { name: "Ask agent" })).toBeNull();
  slot.unmount();
  resetReviewStores();

  const local = page((key) => detailOf(key, { pr: null }));
  const branch = await local.findByTestId("sc-review-title");
  expect(branch.parentElement!.textContent).toBe("scott/forge-host");
  expect(branch.compareDocumentPosition(local.getByTestId("sc-review-state"))).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  // The branch is the title: pressing it copies it, and it is not named a second time.
  expect(local.getAllByTestId("sc-copy-branch")).toHaveLength(1);
  expect(branch.contains(local.getByTestId("sc-copy-branch"))).toBe(true);
});
