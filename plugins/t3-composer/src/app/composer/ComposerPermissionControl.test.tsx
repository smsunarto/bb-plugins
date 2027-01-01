// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { CompactViewportOverrideProvider } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { PermissionPicker } from "./ComposerPermissionControl";
import { CEILING_REASON, permissionModeOptions } from "../../core/permission-modes";

const ALL = ["accept-edits", "auto", "full"] as const;

function renderSheet(props: Partial<Parameters<typeof PermissionPicker>[0]> = {}) {
  const onChange = vi.fn();
  render(
    <CompactViewportOverrideProvider isCompactViewport>
      <PermissionPicker
        value="full"
        providerName="Claude Code"
        options={permissionModeOptions(ALL, "full")}
        onChange={onChange}
        {...props}
      />
    </CompactViewportOverrideProvider>,
  );
  return onChange;
}

describe("PermissionPicker on a phone", () => {
  afterEach(cleanup);

  it("asks how the provider's actions are approved and marks the current mode", async () => {
    renderSheet();
    fireEvent.click(screen.getByRole("button", { name: /^Permission mode: / }));
    const rows = await screen.findAllByRole("menuitemradio");
    expect(
      screen.getByRole("dialog", { name: "How should Claude Code actions be approved?" }),
    ).toBeTruthy();
    expect(rows.map((row) => row.getAttribute("aria-checked"))).toEqual(["false", "false", "true"]);
  });

  it("applies the picked mode", async () => {
    const onChange = renderSheet();
    fireEvent.click(screen.getByRole("button", { name: /^Permission mode: / }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Approve for me/ }));
    expect(onChange).toHaveBeenCalledWith("auto");
  });

  it("shows each mode by name alone, and why a mode above the machine's limit is off", async () => {
    renderSheet({ value: "auto", options: permissionModeOptions(ALL, "auto") });
    fireEvent.click(screen.getByRole("button", { name: /^Permission mode: / }));
    const rows = await screen.findAllByRole("menuitemradio");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Accept Edits",
      "Approve for me",
      `Full Access${CEILING_REASON}`,
    ]);
    expect(rows[2]!.hasAttribute("disabled")).toBe(true);
  });

  it("names the whole mode in the trigger's name and tooltip", () => {
    renderSheet({ value: "auto" });
    const trigger = screen.getByRole("button", { name: "Permission mode: Approve for me" });
    expect(trigger.querySelector("[title]")?.getAttribute("title")).toBe(
      "Permission mode: Approve for me",
    );
  });

  it("stays read-only until the machine's modes are known", () => {
    renderSheet({ options: null });
    const trigger = screen.getByRole("button", { name: /^Permission mode: / });
    expect(trigger.hasAttribute("disabled")).toBe(true);
    expect(trigger.textContent).toContain("Full Access");
  });
});

describe("PermissionPicker on a desktop", () => {
  afterEach(cleanup);

  it("leaves the page scrollable and clickable while open, and gives focus back on Escape", async () => {
    render(
      <CompactViewportOverrideProvider isCompactViewport={false}>
        <PermissionPicker
          value="full"
          providerName="Claude Code"
          options={permissionModeOptions(ALL, "full")}
          onChange={vi.fn()}
        />
      </CompactViewportOverrideProvider>,
    );
    const trigger = screen.getByRole("button", { name: /^Permission mode: / });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    const menu = await screen.findByRole("menu");
    expect(document.body.hasAttribute("data-scroll-locked")).toBe(false);
    expect(document.body.style.pointerEvents).not.toBe("none");
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on a press outside", async () => {
    render(
      <CompactViewportOverrideProvider isCompactViewport={false}>
        <button type="button">Outside</button>
        <PermissionPicker
          value="full"
          providerName="Claude Code"
          options={permissionModeOptions(ALL, "full")}
          onChange={vi.fn()}
        />
      </CompactViewportOverrideProvider>,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: /^Permission mode: / }), { key: "Enter" });
    await screen.findByRole("menu");
    await new Promise((resolve) => setTimeout(resolve, 0));
    fireEvent.pointerDown(screen.getByRole("button", { name: "Outside" }), { button: 0 });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });
});
