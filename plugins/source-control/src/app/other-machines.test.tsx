// @vitest-environment jsdom
import { afterEach, expect, test } from "vite-plus/test";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import type { ExperimentalPanelController } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makeChangeRow, makeKey } from "../../test/builders.ts";
import { type ChangeRow } from "../core/review.ts";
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
