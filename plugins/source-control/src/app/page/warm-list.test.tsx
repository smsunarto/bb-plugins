// @vitest-environment jsdom
import "../../../test/jsdom.ts";
import { cleanup, fireEvent } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  makeChangeRow,
  makeHostRows,
  makeKey,
  makeSourceRows,
  mapKeys,
} from "../../../test/builders.ts";
import { renderSourceControl, resetReviewStores } from "../../../test/review-harness.ts";
import { accountTag, hostTag } from "../../core/ids.ts";
import { ReviewSidebar, useReviewBadge } from "../review-entry.tsx";
import { useChangeSources } from "./sources.ts";

/** How many rows each pass of an opened list had. */
const passes: number[] = [];
function List() {
  passes.push(useChangeSources().rowSets.flat().length);
  return <ReviewSidebar subPath="" />;
}
/** bb's window: the navigation item, always there, and the page once it is opened. */
function Window() {
  const badge = useReviewBadge();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(!open)}>
        Toggle
      </button>
      <output>{badge?.label ?? "no badge"}</output>
      {open && <List />}
    </>
  );
}

const row = (branch: string, title: string) =>
  makeChangeRow({ key: makeKey(branch), branch, title, asked: true });

beforeEach(resetReviewStores);
afterEach(cleanup);

test("a page opened after its rows moved draws the new ones in its first frame, and asks for none", async () => {
  let inbox = [row("a", "First ask")];
  let local = [row("b", "Old local")];
  const reads = vi.fn();
  const slot = renderSourceControl(
    Window,
    {},
    {
      reviewPageOpen: () => ({ ok: true as const }),
      pageSources: () => ({
        hosts: [{ hostId: "host-a", name: "studio-mac" }],
        accounts: [{ login: "mira", active: true }],
        accountsPending: false,
        accountFailures: [],
      }),
      inbox: ({ keys }) => (reads("inbox"), mapKeys(keys, makeSourceRows(inbox))),
      hostChanges: ({ keys }) => (reads("hostChanges"), mapKeys(keys, makeHostRows(local))),
    },
  );
  const toggle = slot.getByRole("button", { name: "Toggle" });
  // Loaded behind the closed page: the badge waits for the page's first opening, as before.
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
  expect(slot.getByRole("status").textContent).toBe("no badge");

  // The server's background reads find news while the page is closed.
  inbox = [row("a", "First ask"), row("c", "Second ask")];
  local = [row("b", "New local")];
  await slot.behavior.experimental_invalidateRpc([accountTag("mira"), hostTag("host-a")]);
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(4));

  fireEvent.click(toggle);
  // Synchronously: no loading state, and nothing to move a moment later.
  const titles = () => slot.queryAllByTestId("sc-nav-row").map((each) => each.textContent);
  expect(titles().join()).toMatch(/Second ask/);
  expect(titles().join()).toMatch(/New local/);
  expect(titles().join()).not.toMatch(/Old local/);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(reads).toHaveBeenCalledTimes(4);
  expect(slot.getByRole("status").textContent).toBe("2 reviews requested");
});

test("an opened list draws rows already read in its first pass, with none thrown away", async () => {
  const inbox = vi.fn(({ keys }: { keys: readonly string[] }) =>
    mapKeys(keys, makeSourceRows([row("a", "First ask")])),
  );
  const slot = renderSourceControl(
    Window,
    {},
    {
      // Held, as its answer would draw the list again.
      reviewPageOpen: () => new Promise(() => {}),
      pageSources: () => ({
        hosts: [],
        accounts: [{ login: "mira", active: true }],
        accountsPending: false,
        accountFailures: [],
      }),
      inbox,
    },
  );
  const toggle = slot.getByRole("button", { name: "Toggle" });
  await vi.waitFor(() => expect(inbox).toHaveBeenCalled(), 10_000);
  await new Promise((resolve) => setTimeout(resolve, 50));
  passes.length = 0;
  fireEvent.click(toggle);
  // The second is React's, for the read that begins on opening.
  expect(passes).toEqual([1, 1]);
});

test("a page the browser has just loaded draws every source's stored rows at once", async () => {
  let answerHosts = () => {};
  const hosts = new Promise<void>((resolve) => (answerHosts = resolve));
  const reads = vi.fn();
  const slot = renderSourceControl(
    ReviewSidebar,
    { subPath: "" },
    {
      reviewPageOpen: () => ({ ok: true as const }),
      pageSources: () => ({
        hosts: [{ hostId: "host-a", name: "studio-mac" }],
        accounts: [{ login: "mira", active: true }],
        accountsPending: false,
        accountFailures: [],
      }),
      inbox: ({ keys }) => (reads(), mapKeys(keys, makeSourceRows([row("a", "First ask")]))),
      hostChanges: async ({ keys }) => {
        await hosts;
        return mapKeys(keys, makeHostRows([row("b", "New local")]));
      },
    },
  );
  await vi.waitFor(() => expect(reads).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The inbox answered first: drawn alone, its rows would move, under a line about reading a host.
  expect(slot.queryAllByTestId("sc-nav-row")).toHaveLength(0);
  expect(slot.queryAllByTestId("sc-source-pending")).toHaveLength(0);
  answerHosts();
  await vi.waitFor(() => expect(slot.queryAllByTestId("sc-nav-row")).toHaveLength(2));
});
