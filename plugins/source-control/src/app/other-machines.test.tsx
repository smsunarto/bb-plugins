// @vitest-environment jsdom
import { afterEach, expect, test } from "vite-plus/test";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { ExperimentalPanelController } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeChangeRow, makeKey } from "../../test/builders.ts";
import { reviewPath, type ChangeRow } from "../core/review.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { OtherMachinesCard } from "./other-machines.tsx";

afterEach(cleanup);

const KEY = makeKey("scott/route", "acme/api", "scott");

const row = (branch: string, repo = "acme/api"): ChangeRow =>
  makeChangeRow({
    key: makeKey(branch, repo, "scott"),
    repo,
    title: branch,
    branch,
    author: null,
    state: "local",
    hostId: "host-b",
    sort: 0,
    updatedAt: null,
  });

function render(
  hostChanges: (keys: string[]) => unknown,
  checkoutChat?: (input: unknown) => unknown,
  panel?: Partial<ExperimentalPanelController>,
  retryHost?: (input: unknown) => unknown,
) {
  const calls: string[][] = [];
  const slot = renderSlot(
    { component: OtherMachinesCard as never },
    { hostId: "host-a", repo: "acme/api", changeKey: KEY, now: 1_000_000, className: "" } as never,
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      experimental_panel: panel,
      rpc: {
        checkoutHosts: () => ({
          hosts: [
            { hostId: "host-a", name: "this-mac", icon: "machine:laptop:apple", checkouts: [] },
            {
              hostId: "host-b",
              name: "build-linux",
              icon: "machine:server:linux",
              checkouts: [
                { path: "/home/scott/api", repo: "acme/api" },
                { path: "/home/scott/web", repo: "acme/web" },
              ],
            },
            // An older server, or one bb has not told its machines yet, sends no icon.
            { hostId: "host-c", name: "laptop", checkouts: [] },
          ],
        }),
        ...(checkoutChat ? { checkoutChat } : {}),
        ...(retryHost ? { retryHost } : {}),
        hostChanges: ({ keys }: { keys: string[] }) => {
          calls.push(keys);
          // No checkout in trouble unless the test says so.
          return Object.fromEntries(
            Object.entries(hostChanges(keys) as Record<string, object>).map(([key, value]) => [
              key,
              { checkouts: [], ...value },
            ]),
          );
        },
      } as never,
    },
  );
  return { slot, calls };
}

test("folded, it reads nothing; opened, it lists this repository's branches on each other host", async () => {
  const { slot, calls } = render((keys) =>
    Object.fromEntries(
      keys.map((key) => [
        key,
        key === "host-b"
          ? {
              read: {
                rows: [row("other"), row("x", "acme/web"), row("scott/route")],
                at: 1_000_000,
              },
              problem: null,
            }
          : { read: { rows: [], at: 1_000_000 }, problem: null },
      ]),
    ),
  );
  expect(calls).toEqual([]);
  await act(async () => slot.getByRole("button", { name: "Other machines" }).click());
  const hosts = await slot.findAllByTestId("sc-other-host");
  expect(hosts.map((host) => host.getAttribute("aria-label"))).toEqual([
    "On build-linux",
    "On laptop",
  ]);
  // Each machine shows bb's icon for its kind and operating system; a row with none, a plain one.
  expect(
    hosts.map((host) => host.querySelector("header [data-icon]")?.getAttribute("data-icon")),
  ).toEqual(["machine:server:linux", "machine:unknown"]);
  await waitFor(() => expect(hosts[0]!.textContent).toContain("This change"));
  // This thread's Change first; another repository's branch not at all.
  expect([...hosts[0]!.querySelectorAll("li")].map((li) => li.textContent)).toEqual([
    "No PRscott/routeThis change",
    "No PRother",
    "apiOpen checkoutNew chat",
  ]);
  expect(hosts[1]!.textContent).toContain("No checkout of acme/api here.");
  expect(calls.flat()).not.toContain("host-a");
});

test("an offline host shows its last read and why, and one never read says only why", async () => {
  const offline = { kind: "host-offline", host: "laptop" };
  const { slot } = render((keys) =>
    Object.fromEntries(
      keys.map((key) => [
        key,
        key === "host-b"
          ? { read: { rows: [row("other")], at: 1_000_000 - 600_000 }, problem: offline }
          : { read: null, problem: offline },
      ]),
    ),
  );
  await act(async () => slot.getByRole("button", { name: "Other machines" }).click());
  const hosts = await slot.findAllByTestId("sc-other-host");
  await waitFor(() =>
    expect(hosts[0]!.textContent).toContain("laptop is not answering. Read 10 min ago."),
  );
  expect(hosts[0]!.textContent).toContain("other");
  expect(hosts[1]!.textContent).toContain("laptop is not answering.");
  expect(hosts[1]!.querySelector("[aria-busy]")).toBeNull();
});

test("a slow checkout's problem stays on it: other repositories on the host read as current", async () => {
  const slow = (path: string) => ({
    path,
    problem: { kind: "host-slow", host: "build-linux", path, seconds: 30 },
    at: 1_000_000 - 180_000,
  });
  const answer = (path: string) => (keys: string[]) =>
    Object.fromEntries(
      keys.map((key) => [
        key,
        key === "host-b"
          ? {
              read: { rows: [row("other")], at: 1_000_000 - 180_000 },
              problem: null,
              checkouts: [slow(path)],
            }
          : { read: { rows: [], at: 1_000_000 }, problem: null },
      ]),
    );
  // This repository's checkout is slow: its section says so, with the age of its last read.
  const mine = render(answer("/home/scott/api"));
  await act(async () => mine.slot.getByRole("button", { name: "Other machines" }).click());
  const hosts = await mine.slot.findAllByTestId("sc-other-host");
  await waitFor(() =>
    expect(hosts[0]!.textContent).toContain(
      "build-linux took longer than 30 s to read api. Read 3 min ago.",
    ),
  );
  expect(hosts[0]!.textContent).not.toContain("not answering");
  expect(hosts[0]!.textContent).toContain("other");
  mine.slot.unmount();
  // Another repository's checkout on the same host is slow: this section is untouched.
  const theirs = render(answer("/home/scott/web"));
  await act(async () => theirs.slot.getByRole("button", { name: "Other machines" }).click());
  const others = await theirs.slot.findAllByTestId("sc-other-host");
  await waitFor(() => expect(others[0]!.textContent).toContain("other"));
  expect(others[0]!.textContent).not.toContain("took longer");
  expect(others[0]!.textContent).not.toContain("not answering");
});

test("a host in trouble has a Retry that reads it again and says so until the read ends", async () => {
  const slow = {
    path: "/home/scott/api",
    problem: { kind: "host-slow", host: "build-linux", path: "/home/scott/api", seconds: 30 },
    at: 1_000_000 - 180_000,
  };
  const asked: unknown[] = [];
  let finish = () => {};
  const { slot, calls } = render(
    (keys) =>
      Object.fromEntries(
        keys.map((key) => [
          key,
          key === "host-b"
            ? {
                read: { rows: [row("other")], at: 1_000_000 - 180_000 },
                problem: null,
                checkouts: [slow],
              }
            : { read: { rows: [], at: 1_000_000 }, problem: null },
        ]),
      ),
    undefined,
    undefined,
    (input) => {
      asked.push(input);
      return new Promise((resolve) => {
        finish = () => resolve({ ok: true });
      });
    },
  );
  await act(async () => slot.getByRole("button", { name: "Other machines" }).click());
  const hosts = await slot.findAllByTestId("sc-other-host");
  const retry = await within(hosts[0]!).findByRole("button", { name: "Retry build-linux" });
  // A host with nothing wrong has none.
  expect(within(hosts[1]!).queryByRole("button", { name: /^Retry/ })).toBeNull();
  const before = calls.length;
  fireEvent.click(retry);
  await waitFor(() => expect(asked).toEqual([{ hostId: "host-b" }]));
  const busy = await within(hosts[0]!).findByRole("button", { name: "Retrying…" });
  expect(busy.hasAttribute("disabled")).toBe(true);
  expect(busy.getAttribute("aria-busy")).toBe("true");
  // The word stays in place under the spinner, so the button keeps its width.
  expect(busy.textContent).toBe("Retry");
  finish();
  await within(hosts[0]!).findByRole("button", { name: "Retry build-linux" });
  await waitFor(() => expect(calls.slice(before).flat()).toContain("host-b"));
});

test("a host none of whose checkouts has read says why, not just its name", async () => {
  const { slot } = render((keys) =>
    Object.fromEntries(
      keys.map((key) => [
        key,
        key === "host-b"
          ? {
              read: null,
              problem: null,
              checkouts: [
                {
                  path: "/x/api",
                  problem: { kind: "tool-missing", tool: "git", host: "build-linux", detail: "" },
                  at: null,
                },
              ],
            }
          : { read: { rows: [], at: 1_000_000 }, problem: null },
      ]),
    ),
  );
  await act(async () => slot.getByRole("button", { name: "Other machines" }).click());
  const hosts = await slot.findAllByTestId("sc-other-host");
  await waitFor(() =>
    expect(hosts[0]!.textContent).toContain(
      "build-linux has no git, so bb cannot read this checkout.",
    ),
  );
  expect(hosts[0]!.querySelector('[aria-busy="true"]')).toBeNull();
});

test("a host not read yet stays pending while the others show", async () => {
  const { slot } = render((keys) =>
    Object.fromEntries(
      keys.map((key) => [
        key,
        key === "host-b"
          ? { read: { rows: [row("other")], at: 1_000_000 }, problem: null }
          : { read: null, problem: null },
      ]),
    ),
  );
  await act(async () => slot.getByRole("button", { name: "Other machines" }).click());
  const hosts = await slot.findAllByTestId("sc-other-host");
  await waitFor(() => expect(hosts[0]!.textContent).toContain("other"));
  expect(hosts[1]!.querySelector('[aria-busy="true"]')).not.toBeNull();
});

test("Open checkout and New chat ask where on the click, and say why when there is nowhere", async () => {
  const asked: unknown[] = [];
  let answer: unknown = { state: "unavailable", reason: "build-linux must be connected." };
  const { slot } = render(
    (keys) =>
      Object.fromEntries(
        keys.map((key) => [key, { read: { rows: [], at: 1_000_000 }, problem: null }]),
      ),
    (input) => {
      asked.push(input);
      return answer;
    },
  );
  await act(async () => slot.getByRole("button", { name: "Other machines" }).click());
  const open = await slot.findByRole("button", { name: "Open checkout /home/scott/api" });
  expect(asked).toEqual([]);
  fireEvent.click(open);
  await waitFor(() =>
    expect(slot.getByRole("status").textContent).toBe("build-linux must be connected."),
  );
  expect(asked).toEqual([{ hostId: "host-b", path: "/home/scott/api" }]);
  answer = {
    state: "ready",
    projectId: "proj_1",
    environmentId: "env_b",
    hostId: "host-b",
    threadId: "thr_b",
  };
  fireEvent.click(open);
  await waitFor(() =>
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
      method: "toThread",
      threadId: "thr_b",
    }),
  );
  fireEvent.click(slot.getByRole("button", { name: "New chat in /home/scott/api" }));
  await waitFor(() =>
    expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
      method: "toCompose",
      options: { projectId: "proj_1", environmentId: "env_b", hostId: "host-b", focusPrompt: true },
    }),
  );
});

/** Opens the card and presses the other host's branch row. */
async function pressBranch(panel?: Partial<ExperimentalPanelController>) {
  const { slot } = render(
    (keys) =>
      Object.fromEntries(
        keys.map((key) => [
          key,
          {
            read: { rows: key === "host-b" ? [row("other")] : [], at: 1_000_000 },
            problem: null,
          },
        ]),
      ),
    undefined,
    panel,
  );
  await act(async () => slot.getByRole("button", { name: "Other machines" }).click());
  fireEvent.click(await slot.findByRole("button", { name: /other/ }));
  return slot;
}

test("a branch on another machine opens its review beside the thread", async () => {
  const slot = await pressBranch({ openTab: () => true });
  expect(slot.inspection.experimental_panelCalls).toEqual([
    {
      method: "openTab",
      options: {
        tab: { id: "review", context: { kind: "thread" }, availability: "action" },
        params: { key: row("other").key },
        title: "Review · other",
      },
    },
  ]);
  expect(slot.inspection.navigateCalls).toEqual([]);
});

test("with no side panel, a branch on another machine opens the review page", async () => {
  const slot = await pressBranch();
  expect(slot.inspection.navigateCalls.at(-1)).toMatchObject({
    method: "toPluginPanel",
    path: "source-control",
    options: { subPath: reviewPath({ key: row("other").key }) },
  });
});

test("when checkoutHosts or hostChanges fails, OtherMachinesCard offers Retry instead of dead-end or infinite skeleton", async () => {
  let failHosts = true;
  const slot = renderSlot(
    { component: OtherMachinesCard as never },
    { hostId: "host-a", repo: "acme/api", changeKey: KEY, now: 1_000_000, className: "" } as never,
    {
      experimental_rpcContract: sourceControlContract,
      pluginId: "source-control",
      rpc: {
        checkoutHosts: () => {
          if (failHosts) throw new Error("hosts rpc down");
          return {
            hosts: [
              { hostId: "host-b", name: "build-linux", icon: "machine:unknown", checkouts: [] },
            ],
          };
        },
        hostChanges: () => {
          throw new Error("host changes down");
        },
      } as never,
    },
  );
  await act(async () => slot.getByRole("button", { name: "Other machines" }).click());
  expect(await slot.findByText(/hosts rpc down/)).toBeTruthy();
  const retryList = slot.getByRole("button", { name: "Retry listing other machines" });

  failHosts = false;
  await act(async () => retryList.click());
  expect(await slot.findByText(/host changes down/)).toBeTruthy();
  expect(slot.getByRole("button", { name: "Retry build-linux" })).toBeTruthy();
});
