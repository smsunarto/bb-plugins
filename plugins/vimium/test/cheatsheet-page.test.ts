import { afterEach, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";

installDom();
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { cleanup, fireEvent } = await import("@testing-library/react");
afterEach(cleanup);

const cheatsheet = async () => {
  const app = await loadPluginApp(() => import("../src/app/app.tsx"));
  return app.navPanels[0]!;
};

test("the cheatsheet calls no command unbound before the shortcuts arrive", async () => {
  const slot = await mountUnanswered(renderSlot, await cheatsheet(), { subPath: "" });
  expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();
});

test("a failed read says so, and Retry or a reconnect reads the shortcuts again", async () => {
  let config: () => Promise<unknown> = async () => {
    throw new Error("offline");
  };
  const slot = renderSlot(
    await cheatsheet(),
    { subPath: "" },
    { sdk: { system: { config: () => config() as never } } },
  );
  await slot.findByRole("alert");
  expect(slot.queryByText("Unbound")).toBeNull();
  expect(slot.container.querySelector(".animate-pulse")).toBeNull();

  config = () => new Promise(() => {});
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  expect(slot.queryByRole("alert")).toBeNull();
  expect(slot.container.querySelector(".animate-pulse")).not.toBeNull();

  config = async () => ({ keybindingOverrides: [] });
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  await slot.behavior.setRealtimeConnectionState("connected");
  expect(slot.container.querySelector(".animate-pulse")).toBeNull();

  // What was read stays up when a later read fails.
  const shown = slot.container.textContent;
  config = async () => {
    throw new Error("offline");
  };
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  expect(slot.container.textContent).toBe(shown);
});

test("Retry shows loading again, and losing the connection neither reads nor brings the error back", async () => {
  const { read, retry } = failedRead();
  let reads = 0;
  const slot = renderSlot(
    await cheatsheet(),
    { subPath: "" },
    { sdk: { system: { config: () => (reads++, read()) as never } } },
  );
  await slot.findByRole("alert");
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  expect(reads).toBe(1);
  expect(slot.queryByRole("alert")).not.toBeNull();
  await retry(slot.container);
  await slot.behavior.setRealtimeConnectionState("connected");
  expect(reads).toBe(3);
  await slot.behavior.setRealtimeConnectionState("reconnecting");
  expect(reads).toBe(3);
  expect(slot.queryByRole("alert")).toBeNull();
});
