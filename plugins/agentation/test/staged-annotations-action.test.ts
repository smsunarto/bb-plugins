import { afterEach, expect, test } from "vite-plus/test";
import type { ComposerMention } from "@get-bb/plugin-sdk/app";
import { createElement, Fragment } from "react";
import { installAgentationDom, makeStoredAnnotation } from "./fixtures.ts";

installAgentationDom();
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { useComposer } = await import("@get-bb/plugin-sdk/app");
const { act, cleanup, fireEvent, screen, waitFor } = await import("@testing-library/react");
const { AgentationStagedAnnotationsAction } =
  await import("../components/staged-annotations-action.tsx");
const { ANNOTATION_MENTION_PROVIDER, annotationMentionItemId } =
  await import("../lib/staging-display.ts");
afterEach(cleanup);

// The list opens from the pill into a portal outside the slot container.
async function openList(
  slot: { findByRole: (role: string, options: { name: string }) => Promise<HTMLElement> },
  count: number,
) {
  fireEvent.click(
    await slot.findByRole("button", { name: `${count} annotation${count === 1 ? "" : "s"}` }),
  );
  return screen;
}

const PLUGIN_ID = "agentation";
const THREAD_ID = "thr_review";

function staged(id: string, comment: string) {
  return makeStoredAnnotation({
    id,
    comment,
    element: "button.save",
    elementPath: "main > button.save",
  });
}

function annotationPill(
  annotationId: string,
  from: number,
): Extract<ComposerMention, { kind: "plugin" }> {
  const label = `[Settings] ${annotationId}`;
  return {
    kind: "plugin",
    pluginId: PLUGIN_ID,
    provider: ANNOTATION_MENTION_PROVIDER,
    id: annotationMentionItemId(annotationId, THREAD_ID),
    label,
    icon: null,
    from,
    to: from + label.length + 1,
  };
}

// A composer that offers a context row, as the T3 Composer draws it.
function ComposerWithContextRow() {
  return createElement(
    "form",
    { "data-promptbox": "" },
    createElement(
      "div",
      { "data-t3-attachments": "" },
      createElement("span", { "data-composer-context-slot": "" }),
    ),
    createElement(
      "div",
      { "data-plugin-composer-action": "" },
      createElement(AgentationStagedAnnotationsAction),
    ),
  );
}

function renderAction(options: {
  text?: string;
  mentions?: readonly ComposerMention[];
  newThread?: boolean;
  submittingBlockedReason?: string;
  contextRow?: boolean;
  rpc: Record<string, (input: unknown) => unknown>;
}) {
  return renderSlot(
    { component: options.contextRow ? ComposerWithContextRow : AgentationStagedAnnotationsAction },
    {},
    {
      pluginId: PLUGIN_ID,
      composer: {
        scope: options.newThread
          ? { kind: "new-thread", projectId: "prj_1" }
          : { kind: "thread", threadId: THREAD_ID, projectId: "prj_1", environmentId: null },
        text: options.text ?? "",
        mentions: options.mentions ?? [],
        submittingBlockedReason: options.submittingBlockedReason,
      },
      rpc: options.rpc,
    },
  );
}

test("a composer's context row shows the batch as a chip of the annotations still waiting", async () => {
  const slot = renderAction({
    contextRow: true,
    text: `@${annotationPill("ann_1", 0).label} `,
    mentions: [annotationPill("ann_1", 0)],
    rpc: {
      listStagedAnnotations: () => ({
        annotations: [staged("ann_1", "Save is misaligned"), staged("ann_2", "Wrong color")],
        threadTitles: {},
      }),
    },
  });
  const chip = await slot.findByRole("button", { name: "1 annotation" });
  expect(chip.textContent).toBe("1 annotation");
  expect(chip.closest("[data-composer-context-slot]")).not.toBeNull();
  // Plugin styles reach the portaled chip through its own root marker.
  expect(chip.closest(`[data-bb-plugin="${PLUGIN_ID}"]`)).not.toBeNull();
  expect(chip.closest(`[data-bb-plugin-scope-${PLUGIN_ID}]`)).not.toBeNull();
  const cell = slot.container.querySelector("[data-plugin-composer-action]")!;
  expect(cell.querySelector('[data-composer-context-anchor="portaled"]')).not.toBeNull();
  expect(cell.querySelector("[data-agentation-staging-action]")).toBeNull();

  const list = await openList(slot, 1);
  expect(
    await list.findAllByRole("button", { name: "Mention annotation in composer" }),
  ).toHaveLength(1);
});

test("a context row stays empty while no annotation is waiting", async () => {
  const slot = renderAction({
    contextRow: true,
    text: `@${annotationPill("ann_1", 0).label} `,
    mentions: [annotationPill("ann_1", 0)],
    rpc: {
      listStagedAnnotations: () => ({
        annotations: [staged("ann_1", "Save is misaligned")],
        threadTitles: {},
      }),
    },
  });
  const contextSlot = slot.container.querySelector("[data-composer-context-slot]")!;
  // The composer hides its row only while the slot has no element children.
  await waitFor(() =>
    expect(
      slot.container.querySelector('[data-composer-context-anchor="portaled"]'),
    ).not.toBeNull(),
  );
  await act(async () => {});
  expect(contextSlot.childElementCount).toBe(0);
});

test("an unreachable plugin server shows no chip in the composer", async () => {
  let calls = 0;
  const slot = renderAction({
    contextRow: true,
    rpc: {
      listStagedAnnotations: () => {
        calls += 1;
        throw new Error("fetch failed");
      },
    },
  });
  await waitFor(() => expect(calls).toBe(1));
  await act(async () => {});
  const contextSlot = slot.container.querySelector("[data-composer-context-slot]")!;
  expect(contextSlot.childElementCount).toBe(0);
  expect(slot.container.querySelector("[data-agentation-staging-action]")).toBeNull();
  expect(slot.queryByRole("alert")).toBeNull();
});

test("mentioning every waiting annotation from the chip still focuses the composer", async () => {
  const slot = renderAction({
    contextRow: true,
    text: "Fix",
    rpc: {
      listStagedAnnotations: () => ({
        annotations: [staged("ann_1", "Save is misaligned"), staged("ann_2", "Wrong color")],
        threadTitles: {},
      }),
    },
  });
  const list = await openList(slot, 2);
  fireEvent.click(await list.findByRole("button", { name: /Mention all/ }));

  await waitFor(() => expect(slot.inspection.composer.focusCount).toBe(1));
  expect(slot.inspection.composer.draft.mentions).toHaveLength(2);
  expect(slot.queryByRole("button", { name: "2 annotations" })).toBeNull();
});

test("the mention button appends the annotation pill after the draft and focuses it", async () => {
  const slot = renderAction({
    text: "Fix",
    rpc: {
      listStagedAnnotations: () => ({
        annotations: [staged("ann_1", "Save is misaligned")],
        threadTitles: {},
      }),
    },
  });
  const list = await openList(slot, 1);
  fireEvent.click(await list.findByRole("button", { name: "Mention annotation in composer" }));

  // The list closes first, then hands focus back to the composer.
  await waitFor(() => expect(slot.inspection.composer.focusCount).toBe(1));
  const { draft, focusCount } = slot.inspection.composer;
  expect(draft.mentions).toHaveLength(1);
  const [pill] = draft.mentions;
  expect(pill).toMatchObject({
    kind: "plugin",
    pluginId: PLUGIN_ID,
    provider: ANNOTATION_MENTION_PROVIDER,
    id: annotationMentionItemId("ann_1", THREAD_ID),
  });
  expect(draft.text.slice(0, pill!.from)).toBe("Fix ");
  expect(draft.text.slice(pill!.to)).toBe(" ");
  expect(focusCount).toBe(1);
});

test("sending an annotation removes only its pill and keeps later mentions aligned", async () => {
  const sent = annotationPill("ann_1", 4);
  const kept = annotationPill("ann_2", 0);
  const thread: ComposerMention = {
    kind: "thread",
    threadId: "thr_other",
    label: "Other",
    from: 0,
    to: "@thread:thr_other".length,
  };
  const prefix = "see ";
  const sentText = `@${sent.label}`;
  const middle = " and ";
  const keptText = `@${kept.label}`;
  const threadText = "@thread:thr_other";
  const text = `${prefix}${sentText}${middle}${keptText} ${threadText}`;
  const keptFrom = prefix.length + sentText.length + middle.length;
  const threadFrom = keptFrom + keptText.length + 1;

  let annotations = [staged("ann_1", "Save is misaligned"), staged("ann_2", "Wrong color")];
  const slot = renderAction({
    text,
    mentions: [
      sent,
      { ...kept, from: keptFrom, to: keptFrom + keptText.length },
      { ...thread, from: threadFrom, to: threadFrom + threadText.length },
    ],
    rpc: {
      listStagedAnnotations: () => ({ annotations, threadTitles: {} }),
      sendStagedAnnotations: () => {
        annotations = annotations.filter((annotation) => annotation.id !== "ann_1");
        return { outcome: "sent", sentIds: ["ann_1"], remainingCount: 1, message: "Sent 1." };
      },
    },
  });
  const list = await openList(slot, 2);
  const [sendFirst] = await list.findAllByRole("button", {
    name: "Send annotation to this thread",
  });
  await act(async () => {
    fireEvent.click(sendFirst!);
  });

  await waitFor(() => expect(slot.inspection.composer.draft.mentions).toHaveLength(2));
  const { draft } = slot.inspection.composer;
  expect(draft.text).toBe(`${prefix}${middle}${keptText} ${threadText}`);
  const [keptPill, threadPill] = draft.mentions;
  expect(keptPill).toMatchObject({ id: kept.id, kind: "plugin" });
  expect(draft.text.slice(keptPill!.from, keptPill!.to)).toBe(keptText);
  expect(draft.text.slice(threadPill!.from, threadPill!.to)).toBe(threadText);
});

test.each([true, false])(
  "submission refreshes staging only when feedback is waiting (staged %s)",
  async (hasFeedback) => {
    // Stand in for the user pressing Enter in the same composer.
    function ActionWithSubmit() {
      const composer = useComposer();
      return createElement(
        Fragment,
        null,
        createElement(AgentationStagedAnnotationsAction),
        createElement("button", { type: "button", onClick: () => void composer.submit() }, "Enter"),
      );
    }
    let reads = 0;
    const slot = renderSlot(
      { component: ActionWithSubmit },
      {},
      {
        pluginId: PLUGIN_ID,
        composer: {
          scope: { kind: "thread", threadId: THREAD_ID, projectId: "prj_1", environmentId: null },
          text: "Ship it",
        },
        rpc: {
          listStagedAnnotations: () => {
            reads += 1;
            return {
              annotations: hasFeedback ? [staged("ann_1", "Save is misaligned")] : [],
              threadTitles: {},
            };
          },
        },
      },
    );
    if (hasFeedback) await slot.findByRole("button", { name: "1 annotation" });
    else await waitFor(() => expect(reads).toBe(1));
    const before = reads;

    await act(async () => {
      fireEvent.click(slot.getByRole("button", { name: "Enter" }));
    });

    expect(slot.inspection.composer.submits).toHaveLength(1);
    expect(reads).toBe(before + (hasFeedback ? 1 : 0));
  },
);

test("the new-thread composer offers mentions and send all", async () => {
  const slot = renderAction({
    newThread: true,
    text: "Fix",
    mentions: [],
    rpc: {
      listStagedAnnotations: () => ({
        annotations: [staged("ann_1", "Save is misaligned"), staged("ann_2", "Wrong color")],
        threadTitles: {},
      }),
    },
  });
  const list = await openList(slot, 2);
  await list.findByRole("button", { name: "Mention all" });
  await list.findByRole("button", { name: "Send all" });
  expect(list.queryByRole("button", { name: "Send annotation to this thread" })).toBeNull();

  const [mentionFirst] = list.getAllByRole("button", { name: "Mention annotation in composer" });
  fireEvent.click(mentionFirst!);
  await waitFor(() => expect(list.queryByRole("button", { name: /Mention all/ })).toBeNull());
  await openList(slot, 2);
  fireEvent.click(await list.findByRole("button", { name: /Mention all/ }));

  // The pills name no thread; the dispatch that creates the thread assigns them.
  const { draft } = slot.inspection.composer;
  expect(draft.mentions.map((mention) => mention.kind === "plugin" && mention.id)).toEqual([
    annotationMentionItemId("ann_1", null),
    annotationMentionItemId("ann_2", null),
  ]);
  expect(draft.text.startsWith("Fix ")).toBe(true);
});

test("send all submits the new-thread draft with every staged annotation", async () => {
  const slot = renderAction({
    newThread: true,
    rpc: {
      listStagedAnnotations: () => ({
        annotations: [staged("ann_1", "Save is misaligned"), staged("ann_2", "Wrong color")],
        threadTitles: {},
      }),
    },
  });
  const list = await openList(slot, 2);
  await act(async () => {
    fireEvent.click(await list.findByRole("button", { name: "Send all" }));
  });

  expect(slot.inspection.composer.submits).toHaveLength(1);
  expect(slot.inspection.composer.draft.text).toBe("");
  expect(slot.inspection.rpcCalls.some((call) => call.method === "sendStagedAnnotations")).toBe(
    false,
  );
});

test("send all sends the complete staged batch to an existing thread", async () => {
  let annotations = [staged("ann_1", "Save is misaligned"), staged("ann_2", "Wrong color")];
  const slot = renderAction({
    text: "Keep this draft",
    rpc: {
      listStagedAnnotations: () => ({ annotations, threadTitles: {} }),
      sendStagedAnnotations: () => {
        annotations = [];
        return {
          outcome: "sent",
          sentIds: ["ann_1", "ann_2"],
          remainingCount: 0,
          message: "Sent 2.",
        };
      },
    },
  });
  const list = await openList(slot, 2);
  await act(async () => {
    fireEvent.click(await list.findByRole("button", { name: "Send all" }));
  });

  expect(slot.inspection.rpcCalls).toContainEqual({
    method: "sendStagedAnnotations",
    input: { annotationIds: ["ann_1", "ann_2"], threadId: THREAD_ID },
  });
  expect(slot.inspection.composer.draft.text).toBe("Keep this draft");
  await waitFor(() => expect(slot.queryByRole("button", { name: "2 annotations" })).toBeNull());
});

test("discard all discards the displayed batch at once, without asking first", async () => {
  let annotations = [staged("ann_1", "Save is misaligned"), staged("ann_2", "Wrong color")];
  const first = annotationPill("ann_1", 0);
  const slot = renderAction({
    text: `${first.label} keep this`,
    mentions: [first],
    rpc: {
      listStagedAnnotations: () => ({ annotations, threadTitles: {} }),
      discardStagedAnnotations: () => {
        annotations = [];
        return {
          outcome: "discarded",
          discardedIds: ["ann_1", "ann_2"],
          remainingCount: 0,
          message: "Discarded 2 annotations.",
        };
      },
    },
  });
  const list = await openList(slot, 2);
  await act(async () => {
    fireEvent.click(await list.findByRole("button", { name: "Discard all staged annotations" }));
  });

  expect(slot.inspection.rpcCalls).toContainEqual({
    method: "discardStagedAnnotations",
    input: { annotationIds: ["ann_1", "ann_2"] },
  });
  expect(screen.queryByRole("dialog", { name: /discard all/iu })).toBeNull();
  expect(slot.inspection.composer.draft.mentions).toEqual([]);
  await waitFor(() => expect(slot.queryByRole("button", { name: "2 annotations" })).toBeNull());
});

test("a row's discard action discards only that annotation", async () => {
  let annotations = [staged("ann_1", "Save is misaligned"), staged("ann_2", "Wrong color")];
  const slot = renderAction({
    rpc: {
      listStagedAnnotations: () => ({ annotations, threadTitles: {} }),
      discardStagedAnnotations: () => {
        annotations = annotations.slice(1);
        return {
          outcome: "discarded",
          discardedIds: ["ann_1"],
          remainingCount: 1,
          message: "Discarded 1 annotation.",
        };
      },
    },
  });
  const list = await openList(slot, 2);
  const [first] = await list.findAllByRole("button", { name: "Discard annotation" });
  await act(async () => {
    fireEvent.click(first!);
  });

  expect(slot.inspection.rpcCalls).toContainEqual({
    method: "discardStagedAnnotations",
    input: { annotationIds: ["ann_1"] },
  });
  expect(await slot.findByRole("button", { name: "1 annotation" })).toBeTruthy();
});

test("a blocked new-thread send retains the draft with every annotation pill for retry", async () => {
  const slot = renderAction({
    newThread: true,
    text: "Fix these",
    submittingBlockedReason: "Choose a provider",
    rpc: {
      listStagedAnnotations: () => ({
        annotations: [staged("ann_1", "Save is misaligned"), staged("ann_2", "Wrong color")],
        threadTitles: {},
      }),
    },
  });
  const list = await openList(slot, 2);
  await act(async () => {
    fireEvent.click(await list.findByRole("button", { name: "Send all" }));
  });

  expect(slot.inspection.composer.submits).toHaveLength(0);
  expect(slot.inspection.composer.draft.text.startsWith("Fix these ")).toBe(true);
  expect(
    slot.inspection.composer.draft.mentions.flatMap((mention) =>
      mention.kind === "plugin" ? [mention.id] : [],
    ),
  ).toEqual([annotationMentionItemId("ann_1", null), annotationMentionItemId("ann_2", null)]);
});

test("a failed refresh keeps the last batch, and a failed first read retries by itself", async () => {
  const waits: Array<{ delay: number; end: () => void }> = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((run: () => void, delay = 0, ...rest: unknown[]) => {
    if (delay < 2_000) return realSetTimeout(run, delay, ...(rest as []));
    waits.push({ delay, end: run });
    return 0;
  }) as unknown as typeof setTimeout;
  const batch = { annotations: [staged("ann_1", "Save is misaligned")], threadTitles: {} };
  let reads = 0;
  let reachable = false;
  try {
    const slot = renderAction({
      rpc: {
        listStagedAnnotations: () => {
          reads += 1;
          if (!reachable) throw new Error("offline");
          return batch;
        },
      },
    });
    await waitFor(() => expect(reads).toBe(1));
    await waitFor(() => expect(waits).toHaveLength(1));
    expect(slot.container.textContent).toBe("");

    reachable = true;
    await act(async () => {
      waits.pop()?.end();
    });
    await slot.findByRole("button", { name: "1 annotation" });

    reachable = false;
    await slot.behavior.emitRealtime("annotations", { type: "annotations" });
    await waitFor(() => expect(reads).toBe(3));
    await act(async () => {});
    expect(slot.queryByRole("button", { name: "1 annotation" })).not.toBeNull();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("failed reads stop after the listed waits, pause out of sight or offline, and resume on return", async () => {
  // Holds the long waits, so a test can end each one.
  const waits: Array<{ delay: number; end: () => void }> = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((run: () => void, delay = 0, ...rest: unknown[]) => {
    if (delay < 2_000) return realSetTimeout(run, delay, ...(rest as []));
    waits.push({ delay, end: run });
    return 0;
  }) as unknown as typeof setTimeout;
  let hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  const show = (visible: boolean) => {
    hidden = !visible;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  let reads = 0;
  let reachable = false;
  const settle = () => act(() => new Promise((resolve) => realSetTimeout(resolve, 0)));
  try {
    const slot = renderAction({
      rpc: {
        listStagedAnnotations: () => {
          reads += 1;
          if (!reachable) throw new Error("offline");
          return { annotations: [], threadTitles: {} };
        },
      },
    });
    const endWait = async () => {
      waits.pop()?.end();
      await settle();
    };
    await settle();
    const delays: number[] = [];
    while (waits.length > 0 && delays.length < 10) {
      delays.push(waits.at(-1)!.delay);
      await endWait();
    }
    expect(delays).toEqual([2_000, 5_000, 15_000, 30_000]);
    expect(reads).toBe(5);

    await act(async () => show(true));
    await settle();
    expect(reads).toBe(6);
    await act(async () => show(false));
    await endWait();
    expect(reads).toBe(6);
    await act(async () => show(true));
    await settle();
    expect(reads).toBe(7);

    await slot.behavior.setRealtimeConnectionState("connecting");
    await endWait();
    expect(reads).toBe(7);
    await act(async () => show(false));
    await slot.behavior.setRealtimeConnectionState("connected");
    await settle();
    expect(reads).toBe(8);
    // Out of sight, a failure starts no wait at all.
    expect(waits).toHaveLength(0);

    reachable = true;
    await act(async () => show(true));
    await settle();
    expect(reads).toBe(9);
    // Nothing is owed after a good read.
    await act(async () => show(true));
    await settle();
    expect(reads).toBe(9);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    Reflect.deleteProperty(document, "hidden");
  }
});
