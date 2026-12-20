// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, cleanup, waitFor } from "@testing-library/react";
import ts from "typescript";
import { afterEach, expect, test, vi } from "vitest";
import type { NoteItem, QueueItem } from "../contract/queue.ts";
import * as A from "../../test/app-fixtures.ts";

const { CAPTAIN, EMPTY_TASKS, deferred, ui: U } = A;
const { banner, crewModels, captainIcons } = await A.loadCaptainSlots();
const NOW = Date.now();
HTMLElement.prototype.animate ??= (() => ({ cancel: () => {} })) as never;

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

test("cold load and reload stay blank until asks arrive, then render immediately", async () => {
  const animate = vi.spyOn(HTMLElement.prototype, "animate");
  for (const warm of [false, true]) {
    if (warm)
      window.localStorage.setItem(
        `captain:banner-layout:${CAPTAIN}`,
        JSON.stringify({ askCount: 1, height: 423, hasHeader: true }),
      );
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
    expect(animate).not.toHaveBeenCalled();
    cleanup();
  }
});

test("switching away and back during a pending read shows no stale card or entrance", async () => {
  const [captainA, captainB] = ["thr_captain_a", "thr_captain_b"];
  const asksA = deferred<{ items: QueueItem[] }>();
  const animate = vi.spyOn(HTMLElement.prototype, "animate");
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
  expect(animate).not.toHaveBeenCalled();
});

test("a late first note appears without animating", async () => {
  const animate = vi.spyOn(HTMLElement.prototype, "animate");
  const { slot, notes, resolveEmpty } = await mountDeferredAll();

  // Resolve asks, crew, and activeTasks empty and wait for React/Query to settle while notes stays pending.
  await resolveEmpty("asks", "crew", "activeTasks");
  expectBlank(slot);
  await act(async () => notes.resolve({ items: [sampleNote] }));
  await slot.findByText("Only note in queue");
  expect(animate).not.toHaveBeenCalled();
});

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

test("stepping keeps a CSS deck with a scrollable body and pinned footer, without layout animation", async () => {
  const animate = vi.spyOn(HTMLElement.prototype, "animate");
  const { slot } = A.renderCaptainBanner(banner, {
    asks: [
      A.makeAsk(),
      A.makeAsk({
        id: "a2",
        text: "Next",
        detail: "Long detail ".repeat(30),
        options: ["First", "Second", "Third", "Fourth"],
      }),
    ],
  });
  const card = await U.findId(slot, "captain-needs-you");
  const measure = vi.spyOn(card, "getBoundingClientRect").mockClear();
  const body = card.querySelector<HTMLElement>("[data-captain-body]")!;
  const footer = card.querySelector("[data-captain-footer]")!;
  const next = U.btn(slot, "Next item");
  body.scrollTo = vi.fn();
  const scrollFooter = vi.fn();
  Object.assign(footer, { scrollTo: scrollFooter });
  const checkDeck = () => {
    expect(card.style.height).toBe("");
    expect(card.classList.contains("h-auto")).toBe(true);
    expect(card.getAttribute("data-captain-fixed")).toBe("true");
    expect(body.className).toContain("overflow-y-auto");
    expect(body.className).toContain("[@media(max-height:640px)]:min-h-[min(5.5rem,50%)]");
    expect(footer.className).toContain("shrink-0");
    expect(footer.className).toContain("[@media(max-height:640px)]:shrink");
    expect(footer.className).toContain("[@media(max-height:640px)]:min-h-0");
    expect(footer.className).toContain("overflow-y-auto");
    expect(footer.className).toContain("[scrollbar-width:none]");
    expect(body.nextElementSibling).toBe(footer);
    expect(U.btn(slot, "Next item")).toBe(next);
    expect(footer.contains(U.btn(slot, "Dismiss"))).toBe(true);
    expect(body.querySelector("h3")?.className).toContain("font-semibold");
    expect(card.className).not.toContain("220px");
    expect(footer.className).toContain("max-h-[min(258px,30dvh)]");
  };
  expect(animate).not.toHaveBeenCalled();
  checkDeck();
  U.clickBtn(slot, "Next item");
  checkDeck();
  expect(footer.contains(U.btn(slot, "Third"))).toBe(true);
  U.clickBtn(slot, "Previous item");
  checkDeck();
  expect(body.scrollTo).toHaveBeenCalledTimes(2);
  expect(scrollFooter).toHaveBeenCalledTimes(2);
  expect(measure).not.toHaveBeenCalled();
  expect(animate).toHaveBeenCalledTimes(2);
  for (const [frames, options] of animate.mock.calls) {
    expect(frames).toEqual([
      { transform: expect.stringContaining("translate3d"), opacity: 0 },
      { transform: "translate3d(0,0,0)", opacity: 1 },
    ]);
    expect(options).toMatchObject({ duration: 180 });
  }
});

test.each(["notes", "crew", "asks"] as const)(
  "reload restores a selected note without flashing another card when %s settles last",
  async (last) => {
    const animate = vi.spyOn(HTMLElement.prototype, "animate");
    window.sessionStorage.setItem("captain.banner.selected." + CAPTAIN, sampleNote.key);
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
    await slot.findByText("Only note in queue");
    expect(animate).not.toHaveBeenCalled();
  },
);
