import { installDom } from "@bb-plugins/testing";
import { test, expect, afterEach } from "bun:test";
installDom();
HTMLElement.prototype.scrollIntoView ??= () => {};
const { fireEvent, cleanup } = await import("@testing-library/react");
const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const app = await loadPluginApp(() => import("../src/app"));
afterEach(cleanup);
async function mount() {
  const slot = renderSlot(
    app.navPanels[0]!,
    { subPath: "" },
    {
      rpc: {
        list: () =>
          ["First", "Second"].map((title, i) => ({
            title,
            id: title,
            target: title,
            time: 100 - i,
            body: "preview",
            sender: "Sender",
            place: "Repo",
          })),
        previews: () => [],
      },
    },
  );
  const root = await slot.findByRole("application");
  await slot.findByText("Second");
  return { slot, root, key: (key: string) => fireEvent.keyDown(root, { key }) };
}
test("navigate, clamp at list boundaries, open and return", async () => {
  const { slot, root, key } = await mount();
  key("j");
  key("ArrowDown");
  expect(root.querySelector("[data-focused=true]")?.textContent).toContain("Second");
  key("Enter");
  expect(slot.getByRole("heading").textContent).toBe("Second");
  key("Escape");
  key("ArrowUp");
  key("k");
  expect(root.querySelector("[data-focused=true]")?.textContent).toContain("First");
});
test("toggle one, select all, cancel and reselect", async () => {
  const { slot, root, key } = await mount();
  const first = slot.getByRole("button", { name: "Select First" });
  fireEvent.click(first);
  expect(slot.getByText("1 selected")).toBeTruthy();
  fireEvent.keyDown(root, { key: "a", ctrlKey: true });
  expect(slot.getByText("2 selected")).toBeTruthy();
  key("Escape");
  expect(first.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(first);
  fireEvent.click(slot.getByText("Cancel"));
  expect(slot.queryByText("1 selected")).toBeNull();
});
