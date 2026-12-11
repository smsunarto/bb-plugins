// @vitest-environment jsdom
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  makeChangeDetail,
  makeChangeFile,
  makeChangeReview,
  makeChangeRow,
  makeDraft as buildDraft,
  makeFilePatch,
  makeReviewItem,
  mapKeys,
} from "../../../test/builders.ts";
import { installJsdomShims } from "../../../test/jsdom.ts";
import {
  renderSourceControl,
  resetReviewStores,
  type SourceControlHandlers as Handlers,
} from "../../../test/review-harness.ts";
import { changeKeySchema, type ChangeKey } from "../../core/ids.ts";
import type { Draft, ReviewItem } from "../../core/items.ts";
import { reviewPath, type ChangeDetail } from "../../core/review.ts";
import { ReviewPanel } from "../review-entry.tsx";
import { getComposerDraft, newComposerKey, openNewComposer } from "./composer-drafts.ts";

installJsdomShims();

const KEY: ChangeKey = changeKeySchema.parse("local:host-a:/work/.git:scott/drafts");
const HEAD = "head-1";
const PATH = "src/a.ts";

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,4 @@",
  " const a = 1;",
  "+const b = 2;",
  "+const c = 3;",
  "+const d = 4;",
].join("\n");

const FILE = makeChangeFile(PATH, { additions: 3, deletions: 0, blob: "b".repeat(40) });

const makeDetail = (head: string): ChangeDetail =>
  makeChangeDetail({
    row: makeChangeRow({
      key: KEY,
      repo: "o/r",
      title: "Zero draft loss",
      branch: "scott/drafts",
      number: 42,
      author: "scott",
      hostId: "host-a",
    }),
    head,
    files: 1,
    additions: 3,
    deletions: 0,
    revision: { head, base: "base-0", source: { kind: "host", hostId: "host-a", path: "/work" } },
    status: { label: "Open", tone: "open", number: 42, noPullRequest: false },
  });

const makeItem = (): ReviewItem =>
  makeReviewItem({
    id: "gh:thread-1",
    origin: { kind: "forge", author: "alex", bot: false, slopcop: false },
    anchor: { path: PATH, line: 2, startLine: null, side: "RIGHT", head: HEAD },
    title: null,
    body: "Please check this.",
    priority: null,
    createdAt: "2026-01-01T00:00:00Z",
  });

const makeDraft = (): Draft =>
  buildDraft({
    anchor: { path: PATH, line: 3, startLine: null, side: "RIGHT", head: HEAD },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  });

function mountReview({
  head = HEAD,
  items = [],
  drafts = [],
  rpc = {},
  tab = "files",
}: {
  head?: string;
  items?: ReviewItem[];
  drafts?: Draft[];
  rpc?: Partial<Handlers>;
  tab?: "files" | "overview" | "commits" | "conversation";
} = {}) {
  const review = makeChangeReview({
    viewer: { login: "scott", avatarUrl: null },
    items,
    drafts,
  });
  let currentHead = head;
  const saved: unknown[] = [];
  let setSubPath!: (next: string) => void;
  function Harness() {
    const [subPath, set] = useState(reviewPath({ key: KEY, tab }));
    useLayoutEffect(() => {
      setSubPath = set;
    }, []);
    return <ReviewPanel subPath={subPath} />;
  }
  const slot = renderSourceControl(
    Harness,
    {},
    {
      changeDetail: ({ keys }) => mapKeys(keys, () => makeDetail(currentHead)),
      checksForChange: ({ keys }) => mapKeys(keys, { read: null, problem: null }),
      changeFiles: () => ({ ok: true as const, files: [FILE], more: false }),
      changePatches: () => ({ ok: true as const, value: { files: [makeFilePatch(PATH, PATCH)] } }),
      changeCommits: () => ({ ok: true as const, commits: [], more: false }),
      changeConversation: () => ({
        ok: true as const,
        description: null,
        items: [],
        readAt: Date.now(),
        stale: null,
      }),
      reviewForChange: ({ keys }) => mapKeys(keys, review),
      saveDraft: ({ draft }) => {
        saved.push(draft);
        return {
          ok: true as const,
          draft: {
            ...draft,
            state: "pending" as const,
            createdAt: 1_700_000_000_000,
            updatedAt: 1_700_000_000_000,
          },
        };
      },
      askForChange: ({ keys }) => mapKeys(keys, { threadId: null }),
      ...rpc,
    },
  );
  return {
    slot,
    saved,
    navigate(nextTab: "files" | "overview" | "commits" | "conversation") {
      act(() => setSubPath(reviewPath({ key: KEY, tab: nextTab })));
    },
    setHead(next: string) {
      currentHead = next;
    },
  };
}

beforeEach(resetReviewStores);

afterEach(() => {
  cleanup();
});

test("supports multiple simultaneous line composers and preserves typed drafts across tab switches", async () => {
  const { slot, navigate } = mountReview();
  await slot.findByTestId("sc-patch");

  // Open two line composers simultaneously in the same file.
  act(() => {
    openNewComposer(KEY, PATH, "additions", 2);
    openNewComposer(KEY, PATH, "additions", 3);
  });

  const boxes = await slot.findAllByRole("textbox", { name: "Comment" });
  expect(boxes).toHaveLength(2);
  fireEvent.change(boxes[0]!, { target: { value: "First line note" } });
  fireEvent.change(boxes[1]!, { target: { value: "Second line note" } });

  // Switch away to Conversation tab and back to Files tab.
  navigate("conversation");
  await slot.findByTestId("sc-conversation");

  navigate("files");
  const restored = (await slot.findAllByRole("textbox", {
    name: "Comment",
  })) as HTMLTextAreaElement[];
  expect(restored).toHaveLength(2);
  expect(restored.map((el) => el.value)).toEqual(["First line note", "Second line note"]);
});

test("Escape on dirty composer preserves typed text in the draft buffer while Cancel clears it", async () => {
  const { slot } = mountReview({ items: [makeItem()], drafts: [makeDraft()] });
  await slot.findByTestId("sc-patch");

  // 1. Reply composer: Escape keeps draft, reopening restores it, Cancel clears it.
  fireEvent.click(await slot.findByTestId("sc-reply"));
  const replyBox = slot.getByRole("textbox", { name: "Reply" }) as HTMLTextAreaElement;
  fireEvent.change(replyBox, { target: { value: "WIP reply" } });
  fireEvent.keyDown(replyBox, { key: "Escape" });
  expect(slot.queryByRole("textbox", { name: "Reply" })).toBeNull();

  fireEvent.click(slot.getByTestId("sc-reply"));
  const reopenedReply = slot.getByRole("textbox", { name: "Reply" }) as HTMLTextAreaElement;
  expect(reopenedReply.value).toBe("WIP reply");

  // Explicit Cancel clears the buffer.
  fireEvent.click(
    within(reopenedReply.closest("[data-testid=sc-composer]")!).getByRole("button", {
      name: "Cancel",
    }),
  );
  expect(slot.queryByRole("textbox", { name: "Reply" })).toBeNull();
  fireEvent.click(slot.getByTestId("sc-reply"));
  expect((slot.getByRole("textbox", { name: "Reply" }) as HTMLTextAreaElement).value).toBe("");

  // 2. Edit composer: Escape keeps edited text; reopening restores it.
  fireEvent.click(slot.getByRole("button", { name: "Edit" }));
  const editBox = slot.getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement;
  fireEvent.change(editBox, { target: { value: "Edited draft text" } });
  fireEvent.keyDown(editBox, { key: "Escape" });
  expect(slot.queryByRole("textbox", { name: "Comment" })).toBeNull();

  fireEvent.click(slot.getByRole("button", { name: "Edit" }));
  expect((slot.getByRole("textbox", { name: "Comment" }) as HTMLTextAreaElement).value).toBe(
    "Edited draft text",
  );
});

test("Cmd+Enter during IME composition does not submit the composer", async () => {
  const { slot, saved } = mountReview();
  await slot.findByTestId("sc-patch");
  act(() => {
    openNewComposer(KEY, PATH, "additions", 2);
  });
  const box = await slot.findByRole("textbox", { name: "Comment" });
  fireEvent.change(box, { target: { value: "日本語テスト" } });

  // Simulated IME composition event: must not submit.
  const composingEvent = new KeyboardEvent("keydown", {
    key: "Enter",
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(composingEvent, "isComposing", { value: true });
  fireEvent(box, composingEvent);
  expect(saved).toHaveLength(0);

  // Non-composing Cmd+Enter submits and clears the stored draft.
  await act(async () => {
    fireEvent.keyDown(box, { key: "Enter", metaKey: true });
    await Promise.resolve();
  });
  expect(saved).toHaveLength(1);
  expect(getComposerDraft(KEY, newComposerKey(PATH, "additions", 2))).toBeNull();
});

test("Ask-from-line failure seeds the failed question into FirstQuestion and closing falls back focus to Ask header button", async () => {
  const { slot } = mountReview({
    rpc: {
      ask: () => ({ ok: false as const, message: "Host timed out" }),
    },
  });
  await slot.findByTestId("sc-patch");
  act(() => {
    openNewComposer(KEY, PATH, "additions", 2);
  });
  const box = await slot.findByRole("textbox", { name: "Comment" });
  fireEvent.change(box, { target: { value: "Why does line 2 allocate?" } });

  await act(async () => {
    fireEvent.click(slot.getByTestId("sc-ask-line"));
    await Promise.resolve();
  });

  // Panel opened, showed the failure, and seeded the failed line question into FirstQuestion.
  const panel = slot.getByTestId("sc-ask-panel") as HTMLDialogElement;
  expect(panel.open).toBe(true);
  await waitFor(() => expect(panel.textContent).toContain("Host timed out"));
  const questionBox = within(panel).getByRole("textbox", {
    name: "Question",
  }) as HTMLTextAreaElement;
  expect(questionBox.value).toBe("Why does line 2 allocate?");

  // Closing AskPanel falls back focus to the header's Ask agent button since the composer trigger unmounted.
  fireEvent.click(within(panel).getByRole("button", { name: "Close" }));
  expect(panel.open).toBe(false);
  expect(document.activeElement).toBe(slot.getByTestId("sc-ask-agent"));
});
