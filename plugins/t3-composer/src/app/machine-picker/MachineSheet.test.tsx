// @vitest-environment jsdom
// The "Run on" sheet before, between and after its reads answer.
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { bbWorld } from "../../../test/bb-composer";
import { ComposerHandleProvider } from "../composer/composer-handle";
import { MachineSheetContent } from "./MachineSheet";
import { resetMachineDataForTest } from "./machine-data";
import { placementSelection } from "../../core/placement";

vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  experimental_machineIconName: () => "Monitor",
}));

function Sheet() {
  const [open, setOpen] = useState(true);
  return (
    <ComposerHandleProvider>
      <button onClick={() => setOpen(!open)}>Open or close</button>
      <MachineSheetContent open={open} titleId="title" onDone={() => {}} onMoreOptions={() => {}} />
    </ComposerHandleProvider>
  );
}
const SHEET = { component: Sheet };
const composer = {
  scope: { kind: "new-thread" as const, projectId: "proj_code" },
  selection: { projectId: "proj_code", ...placementSelection("host_pc", "project-checkout") },
};

function sdk(overrides: { hosts?: object; listProviders?: () => Promise<unknown> } = {}) {
  const world = bbWorld();
  return {
    hosts: { list: async () => world.hosts, ...overrides.hosts },
    environments: { listProviders: overrides.listProviders ?? (async () => world.providers) },
    projects: { get: async () => world.projects[0] },
    subscribe: () => () => {},
  };
}
const open = (reads: object) => renderSlot(SHEET as never, {}, { composer, sdk: reads } as never);
const shimmers = (slot: { container: Element }) =>
  slot.container.querySelectorAll(".animate-pulse").length;
const mac = () => screen.findByRole("button", { name: /^Dev Mac/ });
const wait = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

beforeEach(resetMachineDataForTest);
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  // The reads a test held fail now, before the next one starts afresh.
  await wait();
});

it("claims nothing before its reads answer", async () => {
  const slot = await mountUnanswered(renderSlot, SHEET, {}, { composer });
  expect(shimmers(slot)).toBeGreaterThan(0);
});

it("applies a machine tapped before its environments load, once they do", async () => {
  const world = bbWorld();
  const waiting: (() => void)[] = [];
  const slot = open(
    sdk({
      listProviders: () => new Promise((resolve) => waiting.push(() => resolve(world.providers))),
    }),
  );
  fireEvent.click(await mac());
  await wait();
  expect((await mac()).getAttribute("aria-busy")).toBe("true");
  expect(slot.inspection.composer.selections).toHaveLength(0);
  await act(async () => waiting.forEach((answer) => answer()));
  await waitFor(() => expect(slot.inspection.composer.selections).toHaveLength(1));
  expect(slot.inspection.composer.selections[0]).toMatchObject(
    placementSelection("host_mac", "project-checkout"),
  );
  expect((await mac()).getAttribute("aria-busy")).toBeNull();
});

it("applies only the last of two machines tapped before the environments load", async () => {
  const world = bbWorld();
  const waiting: (() => void)[] = [];
  const slot = open(
    sdk({
      listProviders: () => new Promise((resolve) => waiting.push(() => resolve(world.providers))),
    }),
  );
  fireEvent.click(await mac());
  fireEvent.click(screen.getByRole("button", { name: /^Dev PC/ }));
  await wait();
  // The first tap's read answers last.
  await act(async () => waiting.reverse().forEach((answer) => answer()));
  await wait();
  const hosts = slot.inspection.composer.selections.map((selection) => selection.environment);
  expect(hosts).toEqual([placementSelection("host_pc", "project-checkout").environment]);
});

it("says why a tapped machine could not be applied", async () => {
  open(sdk({ listProviders: () => Promise.reject(new Error("BB is offline")) }));
  fireEvent.click(await mac());
  await waitFor(() => expect(screen.getAllByText("BB is offline").length).toBe(2));
  expect((await mac()).getAttribute("aria-busy")).toBeNull();
});

it("stops shimmering after a failure, and drops the error while Retry runs", async () => {
  const { read, retry } = failedRead();
  const slot = open(sdk({ hosts: { list: read } }));
  await screen.findByText("The read failed.");
  expect(shimmers(slot)).toBe(0);
  await retry(slot.container);
  expect(shimmers(slot)).toBeGreaterThan(0);
});

it("is still loading while one read has failed and another has not answered", async () => {
  const slot = open(
    sdk({
      hosts: { list: () => Promise.reject(new Error("The read failed.")) },
      listProviders: () => new Promise(() => {}),
    }),
  );
  await wait();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(shimmers(slot)).toBeGreaterThan(0);
});

it("shimmers for a check bb has not finished, and reads again when bb says it has", async () => {
  const world = bbWorld();
  const check: Record<string, unknown> = { host_pc: null, host_mac: null };
  const [checkout, ...others] = world.providers;
  const listed = async () => [{ ...checkout, machineAvailability: { ...check } }, ...others];
  let changed!: (event: { changes: string[] }) => void;
  const slot = open({
    ...sdk({ listProviders: listed }),
    subscribe: (args: { event: string; callback: typeof changed }) => {
      if (args.event === "system:changed") changed = args.callback;
      return () => {};
    },
  });
  const row = await screen.findByRole("button", { name: /^project-checkout/ });
  expect(row.querySelector(".animate-pulse")).not.toBeNull();
  expect(shimmers(slot)).toBe(1);
  check["host_pc"] = { status: "setup-required", message: "Install git" };
  await act(async () => changed({ changes: ["environment-availability-changed"] }));
  await screen.findByText("Setup needed");
  expect(shimmers(slot)).toBe(0);
});

it("says so with Retry when bb never finishes a check", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const world = bbWorld();
  const [checkout, ...others] = world.providers;
  const listed = async () => [{ ...checkout, machineAvailability: { host_pc: null } }, ...others];
  const slot = open(sdk({ listProviders: listed }));
  await screen.findByRole("button", { name: /^project-checkout/ });
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(screen.getByRole("alert").textContent).toContain("couldn't check");
  expect(shimmers(slot)).toBe(0);
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await wait();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(shimmers(slot)).toBe(1);
});

it("does not time a check while it is closed", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const world = bbWorld();
  const [checkout] = world.providers;
  open(
    sdk({ listProviders: async () => [{ ...checkout, machineAvailability: { host_pc: null } }] }),
  );
  await screen.findByRole("button", { name: /^project-checkout/ });
  fireEvent.click(screen.getByText("Open or close"));
  await act(async () => vi.advanceTimersByTimeAsync(11_000));
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByText("Open or close"));
  await wait();
  expect(screen.queryByRole("alert")).toBeNull();
});
