// @vitest-environment jsdom
import { createRef } from "react";
import { vi, it, expect, afterEach } from "vitest";
import { render, waitFor, cleanup, fireEvent } from "@testing-library/react";
import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { PresetPicker } from "./preset-picker";
import { PopupComposer } from "./overlay";
import { remember, remembered, defaults, presetSelection } from "./presets";
vi.mock("./overlay", async () => ({ PopupComposer: (await import("react")).createContext(null) }));
let ready = true;
let values: Record<string, string> = {};
vi.mock("@get-bb/plugin-sdk/app", () => ({ useSettings: () => ({ values }) }));
vi.mock("../machine-picker/machine-data", () => ({
  useCurrentPlaces: () =>
    ready
      ? {
          projects: targets.projects.map((id) => ({ id })),
          hosts: targets.hosts.map((id) => ({ id })),
        }
      : {},
}));
vi.mock("@bb-plugins/ui/icon", () => ({ Icon: () => null }));
const code = defaults[0]!,
  chat = defaults[1]!,
  dot = defaults[2]!;
const targets = { projects: [code.projectId!, dot.projectId!], hosts: [code.hostId!] };
afterEach(() => {
  cleanup();
  localStorage.clear();
  ready = true;
  values = {};
});
function mount(restoring = false, apply = (s: ComposerSelection) => s) {
  const handle = {
    selection: presetSelection(code, {}, targets),
    setSelection: vi.fn(async (s: ComposerSelection) => apply(s)),
  };
  const ref = createRef<PluginComposerApi>();
  ref.current = handle as unknown as PluginComposerApi;
  const view = () => (
    <PopupComposer.Provider value={ref}>
      <PresetPicker disabled={false} restoring={restoring} />
    </PopupComposer.Provider>
  );
  const r = render(view());
  return {
    ...r,
    handle,
    refresh: () => r.rerender(view()),
    selected: () => r.container.querySelector("[data-state=on]")?.textContent,
  };
}
it.each(["project", "machine", "environment"])(
  "delayed targets preserve a later manual %s",
  async (field) => {
    ready = false;
    remember(chat);
    const r = mount();
    r.handle.selection = presetSelection(
      field === "project"
        ? dot
        : field === "machine"
          ? { ...code, hostId: "second" }
          : { ...code, environmentProviderId: "other" },
      {},
      { ...targets, hosts: [...targets.hosts, "second"] },
    );
    ready = true;
    r.refresh();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(r.handle.setSelection).not.toHaveBeenCalled();
  },
);
it("host-only and provider-only overrides preserve the other field", () => {
  const current = presetSelection(code, {}, targets);
  expect(
    presetSelection({ ...code, environmentProviderId: undefined, hostId: "second" }, current, {
      ...targets,
      hosts: [...targets.hosts, "second"],
    }).environment,
  ).toMatchObject({
    machine: { hostId: "second" },
    environmentProviderId: code.environmentProviderId,
  });
  expect(
    presetSelection(
      { ...code, hostId: undefined, environmentProviderId: "other" },
      current,
      targets,
    ).environment,
  ).toMatchObject({ environmentProviderId: "other", machine: { hostId: code.hostId } });
});
it("restored draft does not display another tab’s selection", () => {
  remember(code);
  remember(chat);
  const r = mount(true);
  expect(r.selected()).toBeUndefined();
});
it.each(["high", "low", "machine", "environment"])(
  "requested high effort with applied %s",
  async (applied) => {
    remember(chat);
    values = { newThreadPresets: JSON.stringify([{ ...code, reasoningLevel: "high" }, chat, dot]) };
    const r = mount(true, (s) => {
      if (applied === "machine" && s.environment?.type === "provider")
        return {
          ...s,
          environment: { ...s.environment, machine: { type: "existing", hostId: "other" } },
        };
      if (applied === "environment") return { ...s, environment: undefined };
      return { ...s, reasoningLevel: applied };
    });
    fireEvent.click(r.getByText("Code"));
    await waitFor(() =>
      expect(r.getByText("Code").closest("button")?.getAttribute("aria-disabled")).toBe("false"),
    );
    expect(r.selected()).toBe(applied === "high" ? "Code" : undefined);
    expect(remembered(defaults)).toEqual(applied === "high" ? code : chat);
    if (applied !== "high")
      expect(r.getByRole("alert").textContent).toContain(applied === "low" ? "effort" : applied);
  },
);
it("applies a remembered preset without user intervention", async () => {
  remember(chat);
  const r = mount();
  await waitFor(() => expect(r.selected()).toBe("Chat"));
});
