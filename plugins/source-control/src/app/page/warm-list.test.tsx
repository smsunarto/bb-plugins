// @vitest-environment jsdom
import "../../../test/jsdom.ts";
import { cleanup, fireEvent } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { makeChangeRow, makeKey, makeSourceRows, mapKeys } from "../../../test/builders.ts";
import { renderSourceControl, resetReviewStores } from "../../../test/review-harness.ts";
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
