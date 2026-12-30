// @vitest-environment jsdom
import { afterEach, expect, test } from "vite-plus/test";
import { cleanup, waitFor } from "@testing-library/react";
import {
  makeBranch,
  makeCheckoutChange,
  makeKey,
  makeWorkspace,
  mapKeys,
} from "../../test/builders.ts";
import { renderSourceControl } from "../../test/review-harness.ts";
import type { Branch, WorkspaceValue } from "../core/change.ts";
import { checkoutWorkKey, pathChangeKey, type CheckoutWork } from "../core/checkout-work.ts";
import { ChangeDirective } from "./chat-card.tsx";

afterEach(cleanup);

const PATH = "/home/scott/git/dotfiles";
const BRANCH = "scott/zsh";
const KEY = makeKey(BRANCH, "scott/dotfiles", "scott");
/** The branch by where it is checked out: what the branch card's review opens. */
const PATH_KEY = pathChangeKey({ hostId: "host-a", path: PATH, branch: BRANCH });
const message = { id: "m1", threadId: "thread-a", turnId: null, projectId: null };

const branch = (overrides: Partial<Branch> = {}): Branch =>
  makeBranch({
    name: BRANCH,
    head: "abc1234",
    ahead: 2,
    commits: [
      { id: "abc1234", subject: "Load zsh plugins lazily", createdAt: null, conflicted: false },
      { id: "abc1233", subject: "Add the plugin list", createdAt: null, conflicted: false },
    ],
    ...overrides,
  });

/** The named checkout as the server read it: `only` on its checked-out branch. */
function work(only: Branch, overrides: Partial<WorkspaceValue> = {}): CheckoutWork {
  const row = makeCheckoutChange({
    placement: { hostId: "host-a", hostName: "dev-pc", path: PATH, environmentId: "env" },
    branch: only.name,
    key: KEY,
    workspace: makeWorkspace({
      provider: "git",
      path: PATH,
      checkedOut: only.name,
      github: { repo: { owner: "scott", name: "dotfiles" }, headOwner: "scott" },
      branch: only,
      ...overrides,
    }),
  });
  return { row, reviewable: false };
}

function render(
  attributes: Record<string, string>,
  answer: CheckoutWork,
  panel?: { openTab(): boolean },
) {
  const asked: string[] = [];
  const shipped: unknown[] = [];
  const slot = renderSourceControl(
    ChangeDirective,
    { attributes, source: "::source-control", message, openWorkspaceFile: null },
    {
      workAtCheckout: ({ keys }) => {
        asked.push(...keys);
        return mapKeys(keys, answer);
      },
      shipThread: (input) => {
        shipped.push(input);
        return { ok: true as const };
      },
    },
    { experimental_panel: panel },
  );
  return { slot, asked, shipped };
}

test("a checkout named by path shows its unpushed branch, where it is, and ships it", async () => {
  const { slot, asked, shipped } = render({ path: `${PATH}/` }, work(branch()));
  const card = await slot.findByTestId("sc-card-branch");
  const key = checkoutWorkKey({ threadId: "thread-a", path: PATH, branch: null });
  expect(asked).toContain(key);
  expect(card.textContent).toContain("Load zsh plugins lazily");
  expect(card.textContent).toContain(BRANCH);
  expect(card.textContent).toContain("2 commits");
  // The host and folder show; the full path is on hover.
  expect(card.textContent).toContain(`dev-pc · ${PATH.split("/").at(-1)}`);
  expect(card.querySelector(`[title="dev-pc:${PATH}"]`)).toBeTruthy();
  slot.getByTestId("sc-card-create-pr").click();
  await waitFor(() =>
    expect(shipped).toEqual([
      {
        threadId: "thread-a",
        at: key,
        expected: { hostId: "host-a", path: PATH, branch: BRANCH, head: "abc1234" },
        mode: "create-pr",
      },
    ]),
  );
  expect(await slot.findByText("Asked the agent to create a PR.")).toBeTruthy();
  slot.getByTestId("sc-card-ship-to-main").click();
  await waitFor(() =>
    expect(shipped).toEqual([
      {
        threadId: "thread-a",
        at: key,
        expected: { hostId: "host-a", path: PATH, branch: BRANCH, head: "abc1234" },
        mode: "create-pr",
      },
      {
        threadId: "thread-a",
        at: key,
        expected: { hostId: "host-a", path: PATH, branch: BRANCH, head: "abc1234" },
        mode: "ship-to-main",
      },
    ]),
  );
  expect(await slot.findByText("Asked the agent to ship to main.")).toBeTruthy();
});

test("the branch card opens the branch's review beside the thread, with the Change card's button", async () => {
  const { slot } = render({ path: PATH }, work(branch()), { openTab: () => true });
  const card = await slot.findByTestId("sc-card-branch");
  const open = slot.getByTestId("sc-open-review");
  expect(card.contains(open)).toBe(true);
  expect(card.contains(slot.getByTestId("sc-card-create-pr"))).toBe(true);
  expect(card.contains(slot.getByTestId("sc-card-ship-to-main"))).toBe(true);
  expect(open.textContent).toBe("Open review");
  open.click();
  expect(slot.inspection.experimental_panelCalls).toEqual([
    {
      method: "openTab",
      options: {
        tab: { id: "review", context: { kind: "thread" }, availability: "action" },
        params: { key: PATH_KEY },
        title: `Review · ${BRANCH}`,
      },
    },
  ]);
});

test("a pushed branch with no ship left still opens its review", async () => {
  const pushed = branch({
    remote: { ref: `origin/${BRANCH}`, name: BRANCH },
    status: "pushed",
    push: "none",
    ahead: 0,
  });
  const answer = work(pushed);
  if (answer.row.state !== "checkout") throw new Error("fixture");
  // GitHub answered with no pull request and the remote has the head: still a branch card.
  answer.row.local.read!.value.github = null;
  const { slot } = render({ path: PATH }, answer, { openTab: () => true });
  await slot.findByTestId("sc-card-branch");
  expect(slot.queryByTestId("sc-card-create-pr")).toBeNull();
  expect(slot.queryByTestId("sc-card-ship-to-main")).toBeNull();
  const open = slot.getByTestId("sc-open-review");
  expect(open.textContent).toBe("Open review");
  open.click();
  expect(slot.inspection.experimental_panelCalls).toMatchObject([
    { method: "openTab", options: { params: { key: PATH_KEY } } },
  ]);
});

test("a named checkout with only uncommitted files shows no card; with nothing, says so", async () => {
  const none = branch({ commits: [], status: "pushed", push: "none", ahead: 0 });
  const dirty = render(
    { path: PATH, branch: BRANCH },
    work(none, { uncommitted: [{ path: ".zshrc", kind: "modified" }] }),
  );
  expect((await dirty.slot.findByTestId("sc-card-hidden")).textContent).toBe("");
  expect(dirty.slot.queryByTestId("sc-card-create-pr")).toBeNull();
  expect(dirty.slot.queryByTestId("sc-card-ship-to-main")).toBeNull();
  expect(dirty.asked).toContain(
    checkoutWorkKey({ threadId: "thread-a", path: PATH, branch: BRANCH }),
  );
  cleanup();
  const clean = render({ path: PATH }, work(none));
  expect((await clean.slot.findByTestId("sc-card-clean")).textContent).toContain(
    "Nothing left to ship",
  );
  cleanup();
  const gone = render(
    { path: PATH },
    {
      row: { state: "none", reason: `No git repository bb can read at ${PATH} on dev-pc.` },
      reviewable: false,
    },
  );
  expect((await gone.slot.findByTestId("sc-card-none")).textContent).toContain("No git repository");
});

test("a branch card drawn from a read that could not be renewed says so", async () => {
  const answer = work(branch());
  if (answer.row.state !== "checkout") throw new Error("fixture");
  answer.row.local.problem = { kind: "host-offline", host: "dev-pc" };
  const { slot } = render({ path: PATH }, answer);
  await slot.findByTestId("sc-card-branch");
  expect(slot.getByTestId("sc-card-stale").textContent).toContain("This is what bb last read.");
});

test("a path bb cannot read as one is refused without asking the server", () => {
  for (const path of ["~/git/dotfiles", "git/dotfiles", ""]) {
    const { slot, asked } = render({ path }, work(branch()));
    expect(slot.getByTestId("sc-card-invalid").textContent).toContain("absolute path");
    expect(asked).toEqual([]);
    cleanup();
  }
  const { slot } = render({ branch: "two words" }, work(branch()));
  expect(slot.getByTestId("sc-card-invalid").textContent).toContain("not one git allows");
});
