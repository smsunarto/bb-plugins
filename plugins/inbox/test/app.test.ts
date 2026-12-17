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
          ["First", "Second", "Third"].map((title, i) => ({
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
for (const [binding, destination] of [
  ["j", "Third"],
  ["ArrowDown", "Third"],
  ["k", "First"],
  ["ArrowUp", "First"],
] as const) {
  test(binding + " moves one row from the middle", async () => {
    const { slot, root, key } = await mount();
    fireEvent.click(slot.getByText("Second"));
    key("Escape");
    expect(root.querySelector("[data-focused=true]")?.textContent).toContain("Second");
    key(binding);
    expect(root.querySelector("[data-focused=true]")?.textContent).toContain(destination);
  });
}
test("clamp at both boundaries and reopen the last row", async () => {
  const { slot, root, key } = await mount();
  key("ArrowUp");
  expect(root.querySelector("[data-focused=true]")?.textContent).toContain("First");
  key("ArrowDown");
  key("ArrowDown");
  key("ArrowDown");
  expect(root.querySelector("[data-focused=true]")?.textContent).toContain("Third");
  key("Enter");
  expect(slot.getByRole("heading").textContent).toBe("Third");
  key("Escape");
  expect(root.querySelector("[data-focused=true]")?.textContent).toContain("Third");
});
test("toggle one, select all, cancel and reselect", async () => {
  const { slot, root, key } = await mount();
  const first = slot.getByRole("button", { name: "Select First" });
  fireEvent.click(first);
  expect(slot.getByText("1 selected")).toBeTruthy();
  fireEvent.keyDown(root, { key: "a", ctrlKey: true });
  expect(slot.getByText("3 selected")).toBeTruthy();
  key("Escape");
  expect(first.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(first);
  fireEvent.click(slot.getByText("Cancel"));
  expect(slot.queryByText("1 selected")).toBeNull();
});

test("Later stays available without deferred rows and participates in tab navigation", async () => {
  const { slot, root, key } = await mount();
  fireEvent.click(slot.getByTitle("In progress"));
  key("Tab");
  expect(slot.getByTitle("Later").getAttribute("aria-pressed")).toBe("true");
  expect(root.textContent).toContain("Nothing is waiting for later.");
  key("Tab");
  expect(slot.getByTitle("Closed").getAttribute("aria-pressed")).toBe("true");
});
