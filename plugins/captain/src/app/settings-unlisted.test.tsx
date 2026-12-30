// @vitest-environment jsdom
/** Crew models over a picker that, like bb's, replaces a value it does not list and reports that as a change. */
import type { experimental_ProviderModelPicker } from "@get-bb/plugin-sdk/app";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { useEffect, useState, useSyncExternalStore, type ComponentProps } from "react";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { LadderRole, Rung } from "../contract/ladder.ts";
import * as A from "../../test/app-fixtures.ts";

type PickerProps = ComponentProps<typeof experimental_ProviderModelPicker>;

/** The machine's models with their reasoning levels, by provider; the first of each is its default. */
type Catalog = Record<string, Record<string, string[]>>;
const FULL: Catalog = {
  codex: { "gpt-6-astra": ["medium", "high"], "gpt-6-nova": ["medium", "high"] },
  "claude-code": { "claude-opus-5-6": ["medium", "high"] },
};
/** The one list every picker reads; null while it loads or cannot be read. */
const catalog = vi.hoisted(() => ({
  now: null as unknown,
  /** A bb whose picker reports one render after it settles. */
  late: false,
  readers: new Set<() => void>(),
}));
const listNow = (next: Catalog | null) =>
  act(() => {
    catalog.now = next;
    for (const read of catalog.readers) read();
  });

vi.mock("@get-bb/plugin-sdk/app", async (original) => {
  /** What bb's picker shows for `value`: itself where listed, else the nearest it has. */
  const settle = (value: PickerProps["value"], lists: Catalog): PickerProps["value"] => {
    const providerId = value.providerId in lists ? value.providerId : Object.keys(lists)[0]!;
    const models = lists[providerId]!;
    const model = value.model in models ? value.model : Object.keys(models)[0]!;
    const levels = models[model]!;
    const reasoningLevel = levels.includes(value.reasoningLevel) ? value.reasoningLevel : levels[0];
    return { ...value, providerId, model, reasoningLevel } as PickerProps["value"];
  };
  function Picker({ value, onChange }: PickerProps) {
    const [open, setOpen] = useState(false);
    const lists = useSyncExternalStore(
      (read) => {
        catalog.readers.add(read);
        return () => catalog.readers.delete(read);
      },
      () => catalog.now as Catalog | null,
    );
    const shown = lists ? settle(value, lists) : value;
    // Once for each new list or value. bb also repeats it to a new callback; nothing may need that.
    const held = JSON.stringify(value);
    const [seen, setSeen] = useState("");
    useEffect(() => {
      if (catalog.late && seen !== held) return setSeen(held);
      const settled = lists ? settle(value, lists) : value;
      if (JSON.stringify(settled) !== held) onChange(settled);
      // oxlint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-effect-dependencies -- see above
    }, [held, lists, seen]);
    const levels = lists?.[shown.providerId]?.[shown.model] ?? [];
    const level = (reasoningLevel: string | undefined) =>
      reasoningLevel && onChange({ ...shown, reasoningLevel } as PickerProps["value"]);
    return (
      <>
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => setOpen(!open)}
          onKeyDown={({ key }) =>
            key === "ArrowLeft" && level(levels[levels.indexOf(shown.reasoningLevel) - 1])
          }
        >
          {shown.model} {shown.reasoningLevel}
        </button>
        {open
          ? createPortal(
              <>
                {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- a phone drawer's backdrop */}
                <div data-testid="backdrop" onClick={() => setOpen(false)} />
                {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape closes it */}
                <dialog open onKeyDown={({ key }) => key === "Escape" && setOpen(false)}>
                  {Object.keys(lists?.[shown.providerId] ?? {}).map((model) => (
                    <button
                      key={model}
                      type="button"
                      onClick={() => {
                        setOpen(false);
                        onChange(settle({ ...shown, model }, lists!));
                      }}
                    >
                      Pick {model}
                    </button>
                  ))}
                  {/* The slider: it reports as the finger lifts, before any click. */}
                  <input type="range" aria-label="Reasoning" onPointerUp={() => level(levels[0])} />
                </dialog>
              </>,
              document.body,
            )
          : null}
      </>
    );
  }
  return { ...(await original<object>()), experimental_ProviderModelPicker: Picker };
});

const U = A.ui;
const { crewModels: section } = await A.loadCaptainSlots();

beforeEach(() => {
  catalog.now = FULL;
  catalog.late = false;
});
afterEach(cleanup);

const rung = (model: string, providerId = "codex", reasoningLevel = "high"): Rung => ({
  providerId,
  model,
  reasoningLevel,
});
const ASTRA = rung("gpt-6-astra");
const NOVA = rung("gpt-6-nova");
const OPUS = rung("claude-opus-5-6", "claude-code");
const GONE = rung("gpt-5-gone");
const NO_ASTRA: Catalog = { ...FULL, codex: { "gpt-6-nova": ["medium", "high"] } };
const KEPT = "Captain keeps it until you replace it.";

async function open(implement: Rung[], defaults: Rung[] = [OPUS, ASTRA]) {
  const saved: { role: LadderRole; rungs: Rung[] | null }[] = [];
  let rungs: Rung[] | null = implement;
  const ladder = () => ({
    affectedCaptains: [{ threadId: "thr_one", name: "First" }],
    roles: [
      {
        role: "implement",
        label: "Implement",
        rungs: rungs ?? defaults,
        custom: rungs !== null,
        defaults,
      },
      { role: "review", label: "Review", rungs: [OPUS], custom: false, defaults: [OPUS] },
    ],
  });
  const slot = A.renderCaptainSlot(
    section,
    {},
    {
      rpc: {
        ladders: ladder,
        linearProblem: () => null,
        setLadder: (input: (typeof saved)[number]) => {
          saved.push(input);
          rungs = input.rungs;
          return ladder().roles[0];
        },
      },
    },
  );
  const role = await slot.findByRole("region", { name: "Implement ladder" });
  // The pickers report, and the rows settle that, after the first paint.
  await act(async () => {});
  const rows = () => within(role).getAllByRole("listitem");
  const opener = (at: number) =>
    rows()[at]!.querySelector("[aria-haspopup]:not([hidden] *)") as HTMLElement;
  return {
    slot,
    saved,
    role,
    rows,
    opener,
    /** What a row shows, past its number: its model, reasoning and any word on it. */
    shows: (at: number) =>
      [...rows()[at]!.querySelectorAll("[data-captain-unlisted], [aria-haspopup]:not([hidden] *)")]
        .map((el) => el.textContent)
        .join(),
    /** No change waits for Apply. */
    untouched: () => slot.queryByRole("button", { name: "Apply" }) === null,
    pick: (at: number, model: string) => {
      fireEvent.click(opener(at));
      fireEvent.click(within(document.body).getByRole("button", { name: `Pick ${model}` }));
    },
    /** Another tab, or `bb captain`, changed the ladder. */
    elsewhere: async (next: Rung[]) => {
      rungs = next;
      await act(() => slot.experimental_invalidateRpc(null));
    },
  };
}

test.each<[string, Rung, string]>([
  ["model", GONE, "Not in bb's list of codex models."],
  [
    "provider",
    rung("gemini-4-neon", "acp-antigravity"),
    "bb does not list the provider acp-antigravity.",
  ],
  [
    "reasoning level",
    { ...ASTRA, reasoningLevel: "ultra" },
    "bb does not list ultra reasoning for this model.",
  ],
])(
  "a %s bb does not list stays, says so, and is saved as it is with another rung's change",
  async (_, kept, reason) => {
    const s = await open([OPUS, kept, ASTRA]);
    const word = `${kept.model} ${kept.reasoningLevel}Replace${reason} ${KEPT}`;
    expect(s.shows(1)).toBe(word);
    expect(s.untouched()).toBe(true);

    s.pick(2, "gpt-6-nova");
    expect(s.shows(1)).toBe(word);
    U.clickBtn(s.slot, "Apply");
    await waitFor(() =>
      expect(s.saved).toEqual([{ role: "implement", rungs: [OPUS, kept, NOVA] }]),
    );
    await waitFor(() => expect(s.untouched()).toBe(true));
    expect(s.shows(1)).toBe(word);
  },
);

test("Cancel and Reset to default leave nothing behind, also where a default is not listed", async () => {
  const s = await open([ASTRA, GONE], [OPUS, rung("gpt-5-old")]);
  s.pick(0, "gpt-6-nova");
  expect(s.untouched()).toBe(false);
  U.clickBtn(s.slot, "Cancel");
  expect(s.untouched()).toBe(true);
  expect(s.shows(0)).toBe("gpt-6-astra high");
  expect(s.shows(1)).toContain("gpt-5-gone high");

  s.pick(0, "gpt-6-nova");
  U.clickBtn(s.slot, "Reset to default");
  expect(s.shows(1)).toContain("gpt-5-old high");
  U.clickBtn(s.slot, "Apply");
  await waitFor(() => expect(s.saved).toEqual([{ role: "implement", rungs: null }]));
  await waitFor(() => expect(s.untouched()).toBe(true));
  U.hasText(s.role, "default");
  expect(s.shows(1)).toContain("gpt-5-old high");
});

test("Replace is an edit: it puts bb's own pick in the picker, and Cancel takes it back", async () => {
  const s = await open([GONE]);
  const replace = () =>
    within(s.role).getByRole("button", { name: "Replace rung 1 with codex gpt-6-astra high" });
  fireEvent.click(replace());
  expect(s.shows(0)).toBe("gpt-6-astra high");
  expect(document.activeElement).toBe(s.opener(0));
  U.clickBtn(s.slot, "Cancel");
  expect(s.shows(0)).toContain("gpt-5-gone high");

  fireEvent.click(replace());
  s.pick(0, "gpt-6-nova");
  U.clickBtn(s.slot, "Apply");
  await waitFor(() => expect(s.saved).toEqual([{ role: "implement", rungs: [NOVA] }]));
});

test.each<[string, (s: Awaited<ReturnType<typeof open>>) => void]>([
  [
    "the slider, which reports before any click",
    (s) => {
      fireEvent.click(s.opener(0));
      fireEvent.pointerUp(within(document.body).getByRole("slider"));
    },
  ],
  [
    "an arrow key on the closed picker",
    (s) => fireEvent.keyDown(s.opener(0), { key: "ArrowLeft" }),
  ],
])("a reasoning level set with %s is a person's", async (_, set) => {
  const s = await open([ASTRA]);
  set(s);
  expect(s.shows(0)).toBe("gpt-6-astra medium");
  U.clickBtn(s.slot, "Apply");
  await waitFor(() =>
    expect(s.saved).toEqual([
      { role: "implement", rungs: [{ ...ASTRA, reasoningLevel: "medium" }] },
    ]),
  );
});

test.each<[string, () => void]>([
  ["Escape", () => fireEvent.keyDown(within(document.body).getByRole("dialog"), { key: "Escape" })],
  ["a tap beside it", () => fireEvent.click(within(document.body).getByTestId("backdrop"))],
])("a picker opened while the list loads, and left with %s, changes nothing", async (_, leave) => {
  catalog.now = null;
  const s = await open([GONE]);
  fireEvent.click(s.opener(0));
  leave();
  listNow(FULL);
  expect(s.untouched()).toBe(true);
  expect(s.shows(0)).toContain(KEPT);
});

test("a model that leaves the list after a pick and Cancel stays, also once the list cannot be read", async () => {
  const s = await open([ASTRA]);
  s.pick(0, "gpt-6-nova");
  U.clickBtn(s.slot, "Cancel");
  for (const list of [NO_ASTRA, null]) {
    listNow(list);
    expect(s.untouched()).toBe(true);
    expect(s.shows(0)).toBe(`gpt-6-astra highReplaceNot in bb's list of codex models. ${KEPT}`);
  }
});

test("a bb whose picker reports one render late still changes nothing by itself", async () => {
  catalog.late = true;
  const s = await open([GONE, ASTRA]);
  expect(s.untouched()).toBe(true);
  expect(s.shows(0)).toContain(KEPT);
  s.pick(1, "gpt-6-nova");
  await waitFor(() => expect(s.shows(1)).toBe("gpt-6-nova high"));
  expect(s.shows(0)).toContain(KEPT);
});

test("a pick and Reset to default in one step leave the default's word on its row", async () => {
  const s = await open([ASTRA], [GONE]);
  fireEvent.click(s.opener(0));
  const pick = within(document.body).getByRole("button", { name: "Pick gpt-6-nova" });
  await act(async () => {
    pick.click();
    U.btn(s.role, "Reset to default").click();
  });
  expect(s.shows(0)).toContain("gpt-5-gone high");
  expect(s.shows(0)).toContain(KEPT);
});

test("a draft keeps a rung bb does not list, also once another tab took it off the saved ladder", async () => {
  const s = await open([ASTRA, GONE]);
  U.clickBtn(s.role, "Move rung 1 down");
  await s.elsewhere([OPUS, ASTRA]);
  expect(s.shows(0)).toContain("gpt-5-gone high");
  U.clickBtn(s.slot, "Apply");
  await waitFor(() => expect(s.saved).toEqual([{ role: "implement", rungs: [GONE, ASTRA] }]));
});

test("bb may settle the reasoning level of the model a person just picked, and of no other", async () => {
  const s = await open([ASTRA, OPUS]);
  s.pick(0, "gpt-6-nova");
  // As for a model whose levels bb looks up once it is picked.
  listNow({
    ...FULL,
    codex: { ...FULL["codex"], "gpt-6-nova": ["low"] },
    "claude-code": { "claude-opus-5-6": ["low"] },
  });
  expect(s.shows(0)).toBe("gpt-6-nova low");
  expect(s.shows(1)).toContain("claude-opus-5-6 high");
  U.clickBtn(s.slot, "Apply");
  await waitFor(() => expect(s.untouched()).toBe(true));
  expect(s.saved[0]?.rungs).toEqual([{ ...NOVA, reasoningLevel: "low" }, OPUS]);
  listNow(FULL);
  expect(s.shows(0)).toBe(
    `gpt-6-nova lowReplacebb does not list low reasoning for this model. ${KEPT}`,
  );
  expect(s.untouched()).toBe(true);
});

test("a replaced model that bb lists again can be picked again", async () => {
  catalog.now = NO_ASTRA;
  const s = await open([ASTRA]);
  U.clickBtn(s.role, /^Replace rung 1/u);
  expect(s.shows(0)).toBe("gpt-6-nova high");
  listNow(FULL);
  s.pick(0, "gpt-6-astra");
  expect(s.shows(0)).toBe("gpt-6-astra high");
});

test("a rung added after a pick bb still looks up settles with it", async () => {
  const s = await open([ASTRA]);
  s.pick(0, "gpt-6-nova");
  U.clickBtn(s.role, "Add rung");
  listNow({ ...FULL, codex: { ...FULL["codex"], "gpt-6-nova": ["low"] } });
  expect([0, 1].map(s.shows)).toEqual(["gpt-6-nova low", "gpt-6-nova low"]);
});

test("two picks bb settles at once are both saved, also after a move", async () => {
  const s = await open([ASTRA, OPUS, ASTRA]);
  s.pick(0, "gpt-6-nova");
  s.pick(2, "gpt-6-nova");
  U.clickBtn(s.role, "Move rung 1 down");
  listNow({ ...FULL, codex: { ...FULL["codex"], "gpt-6-nova": ["low"] } });
  const low = { ...NOVA, reasoningLevel: "low" };
  expect([0, 1, 2].map(s.shows)).toEqual([
    "claude-opus-5-6 high",
    "gpt-6-nova low",
    "gpt-6-nova low",
  ]);
  U.clickBtn(s.slot, "Apply");
  await waitFor(() => expect(s.saved).toEqual([{ role: "implement", rungs: [OPUS, low, low] }]));
});

test("Add rung after an unlisted one adds a rung that can be changed", async () => {
  const s = await open([GONE]);
  U.clickBtn(s.role, "Add rung");
  expect(s.shows(1)).toBe("gpt-6-astra high");
  s.pick(1, "gpt-6-nova");
  U.clickBtn(s.slot, "Apply");
  await waitFor(() => expect(s.saved).toEqual([{ role: "implement", rungs: [GONE, NOVA] }]));
});
