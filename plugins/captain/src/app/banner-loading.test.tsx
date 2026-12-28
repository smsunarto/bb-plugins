// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import ts from "typescript6";
import { afterEach, expect, test, vi } from "vitest";
import type { NoteItem, QueueItem } from "../contract/queue.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, EMPTY_TASKS, deferred, ui: U } = A;
const { banner, crewModels, captainIcons } = await A.loadCaptainSlots();
const NOW = Date.now();
/** Where the row left open is kept across a reload. */
const SELECTED = `captain.banner.selected.${CAPTAIN}`;

const decision: QueueItem = A.makeAsk({ since: NOW - 5 * 60_000 });
const sampleNote: NoteItem = A.makeNote({
  text: "Only note in queue",
  detail: "Notes loaded last.",
  since: NOW - 2 * 60_000,
});

const mount = (threadId: string, rpc: Record<string, (...args: never[]) => unknown> = {}) =>
  A.renderCaptainBanner(banner, { threadId, pluginId: "captain", rpc }).slot;
const switchTo = (slot: ReturnType<typeof mount>, threadId: string) =>
  slot.setComposerScope({ kind: "thread", threadId, projectId: "proj_home", environmentId: null });
function expectBlank(slot: ReturnType<typeof mount>) {
  expect(slot.container.querySelector(":scope > :not([data-captain-overview-anchor])")).toBeNull();
}

afterEach(() => (vi.unstubAllGlobals(), A.cleanupBannerTest(), vi.restoreAllMocks()));

async function mountDeferredAll() {
  const d = {
    asks: deferred<{ items: QueueItem[] }>(),
    crew: deferred<{ items: unknown[] }>(),
    notes: deferred<{ items: NoteItem[] }>(),
    activeTasks: deferred<typeof EMPTY_TASKS>(),
  };
  const called = new Set<string>();
  const slot = mount(
    CAPTAIN,
    Object.fromEntries(Object.entries(d).map(([n, i]) => [n, () => (called.add(n), i.promise)])),
  );
  await waitFor(() => expect([...called].sort()).toEqual(["activeTasks", "asks", "crew", "notes"]));
  const resolveEmpty = async (...keys: (keyof typeof d)[]) =>
    act(async () => {
      for (const k of keys) {
        if (k === "activeTasks") d.activeTasks.resolve(EMPTY_TASKS);
        else d[k].resolve({ items: [] });
      }
      await U.settle(20);
    });
  return { slot, ...d, resolveEmpty };
}

test("a first load and a reload with a row left open stay blank until asks arrive, then show at once", async () => {
  for (const reload of [false, true]) {
    if (reload) window.sessionStorage.setItem(SELECTED, decision.key);
    const captains = deferred<{ ids: string[] }>();
    const asks = deferred<{ items: QueueItem[] }>();
    const slot = mount(CAPTAIN, { captains: () => captains.promise, asks: () => asks.promise });
    expectBlank(slot);
    await act(async () => {
      captains.resolve({ ids: [CAPTAIN] });
      await U.settle(20);
    });
    expectBlank(slot);
    await act(async () => asks.resolve({ items: [decision] }));
    await U.findId(slot, "captain-needs-you");
    expect(U.openKey()).toBe(decision.key);
    cleanup();
  }
});

test("switching away and back during a pending read shows no stale card", async () => {
  const [captainA, captainB] = ["thr_captain_a", "thr_captain_b"];
  const asksA = deferred<{ items: QueueItem[] }>();
  const slot = mount(captainB, {
    captains: () => ({ ids: [captainA, captainB] }),
    asks: ({ captainId }: { captainId: string }) =>
      captainId === captainA ? asksA.promise : { items: [decision] },
  });
  // Prime captainB in the query cache first.
  await U.findId(slot, "captain-needs-you");
  await switchTo(slot, captainA);
  expectBlank(slot);

  // Leave captainA before it loads and return to already-loaded captainB.
  await switchTo(slot, captainB);
  await U.findId(slot, "captain-needs-you");
  U.hasText(slot.container, "Pick the cache backend");
});

test("a late first note shows once it arrives, never All clear before it", async () => {
  const { slot, notes, resolveEmpty } = await mountDeferredAll();

  // Resolve asks, crew, and activeTasks empty and wait for React/Query to settle while notes stays pending.
  await resolveEmpty("asks", "crew", "activeTasks");
  expectBlank(slot);
  await act(async () => notes.resolve({ items: [sampleNote] }));
  await slot.findByText("Only note in queue");
});

test("the queue is not called clear until the tasks are read too", async () => {
  const { slot, resolveEmpty } = await mountDeferredAll();
  await resolveEmpty("asks", "crew", "notes");
  U.noText(slot.container, "All clear");
  await resolveEmpty("activeTasks");
  await slot.findByText("All clear");
});

test.each([
  ["activeTasks", "tasks"],
  ["asks", "questions"],
] as const)(
  "retrying a first read of %s that failed keeps the banner, its reason and focus on Retry",
  async (method, what) => {
    const second = deferred<unknown>();
    let reads = 0;
    const slot = mount(CAPTAIN, {
      notes: () => ({ items: [sampleNote] }),
      [method]: () => {
        reads += 1;
        if (reads === 1) throw new Error("no connection");
        return second.promise;
      },
    });
    const card = await U.findId(slot, "captain-needs-you");
    const strip = () => card.querySelector<HTMLElement>("[data-captain-read-problem]")!;
    U.hasText(strip(), `Couldn’t load ${what}`);
    const retry = U.btn(strip(), "Retry");
    act(() => retry.focus());
    fireEvent.click(retry);
    await waitFor(() => expect(retry.textContent).toBe("Retrying…"));
    // The read is still out: what was on show stays, and a second press asks for nothing more.
    await act(() => U.settle(50));
    fireEvent.click(retry);
    U.hasText(strip(), `Couldn’t load ${what}`);
    U.hasText(card, "Only note in queue");
    U.focused(retry);
    expect(reads).toBe(2);

    await act(async () => second.resolve(method === "asks" ? { items: [decision] } : EMPTY_TASKS));
    await waitFor(() => expect(strip()).toBeNull());
    U.hasText(card, method === "asks" ? "Pick the cache backend" : "Only note in queue");
    expect(card.contains(document.activeElement)).toBe(true);
  },
);

test("makes zero localStorage reads on a non-Captain thread even when storage has other keys", async () => {
  window.localStorage.setItem("bb:theme", "dark");
  window.localStorage.setItem("other-plugin:pref", "1");
  const getItem = vi.spyOn(Storage.prototype, "getItem");

  // 1. Non-Captain thread with non-empty localStorage: zero getItem calls while captains loads and after.
  const captains = deferred<{ ids: string[] }>();
  const ordinary = mount("thr_ordinary", { captains: () => captains.promise });
  expect(getItem).not.toHaveBeenCalled();

  await act(async () => captains.resolve({ ids: [CAPTAIN] }));
  await waitFor(() =>
    expect(ordinary.container.querySelector("[data-captain-overview-anchor]")).toBeNull(),
  );
  expect(getItem).not.toHaveBeenCalled();
  cleanup();
});

test("rendered Captain loaders and every JSX animate-pulse/Skeleton honour prefers-reduced-motion", () => {
  const checkPulses = (container: HTMLElement) => {
    const pulses = [...container.querySelectorAll(".animate-pulse")];
    expect(pulses.length).toBeGreaterThan(0);
    for (const el of pulses) expect(el.className).toContain("motion-reduce:animate-none");
    cleanup();
  };
  const never = new Promise<never>(() => undefined);
  for (const [slotDef, method] of [
    [crewModels, "ladders"],
    [captainIcons, "captainIcons"],
  ] as const) {
    checkPulses(
      A.renderCaptainSlot(slotDef, {}, { pluginId: "captain", rpc: { [method]: () => never } })
        .container,
    );
  }

  const appDir = join(import.meta.dirname);
  const violations: string[] = [];
  for (const file of readdirSync(appDir).filter(
    (n) => n.endsWith(".tsx") && !n.includes(".test."),
  )) {
    const sf = ts.createSourceFile(
      file,
      readFileSync(join(appDir, file), "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    const visit = (node: ts.Node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const tag = node.tagName.getText(sf);
        const cls =
          node.attributes.properties
            .find(
              (p): p is ts.JsxAttribute =>
                ts.isJsxAttribute(p) && p.name.getText(sf) === "className",
            )
            ?.initializer?.getText(sf) ?? "";
        if (
          (tag === "Skeleton" || cls.includes("animate-pulse")) &&
          !cls.includes("motion-reduce:animate-none")
        )
          violations.push(
            `${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} (<${tag}> missing motion-reduce:animate-none)`,
          );
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  expect(violations).toEqual([]);
});

test("an opened row scrolls inside the banner with its answers in reach, and nothing is measured", async () => {
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [
      A.makeAsk(),
      A.makeAsk({ id: "a2", text: "Next", detail: "Long detail ".repeat(30), options: ["Third"] }),
    ],
  });
  const card = await U.findId(slot, "captain-needs-you");
  const measure = vi.spyOn(card, "getBoundingClientRect");
  const body = card.querySelector<HTMLElement>("[data-captain-body]")!;
  const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
  for (const key of ["ask:a1", "ask:a2"]) {
    U.toggleRow(key);
    // The list scrolls inside the frame; the answers stick to its bottom edge.
    expect(card.querySelector("[data-captain-body]")).toBe(body);
    U.tokens(body, "overflow-y-auto min-h-0 [scrollbar-width:none]");
    const answers = U.row(key).querySelector("[data-captain-answers]")!;
    expect(body.contains(answers)).toBe(true);
    U.tokens(answers, "sticky bottom-0 bg-popover");
    // A row opened near the bottom comes into view.
    expect(scrolled.mock.contexts.at(-1)).toBe(U.row(key));
  }
  expect(card.style.height).toBe("");
  expect(measure).not.toHaveBeenCalled();
});

test.each(["notes", "crew", "asks"] as const)(
  "a reload brings back the note left open, and nothing else first, when %s settles last",
  async (last) => {
    window.sessionStorage.setItem(SELECTED, sampleNote.key);
    const { slot, asks, notes, crew, resolveEmpty } = await mountDeferredAll();
    await resolveEmpty("activeTasks");
    const settle = {
      asks: () => asks.resolve({ items: [decision] }),
      notes: () => notes.resolve({ items: [sampleNote] }),
      crew: () => crew.resolve({ items: [] }),
    };
    for (const source of ["asks", "crew", "notes"] as const) {
      if (source === last) continue;
      await act(async () => {
        settle[source]();
        await U.settle(20);
      });
      expectBlank(slot);
    }
    await act(async () => settle[last]());
    await waitFor(() => expect(U.openKey()).toBe(sampleNote.key));
    U.hasText(U.row(sampleNote.key), "Notes loaded last.");
  },
);
