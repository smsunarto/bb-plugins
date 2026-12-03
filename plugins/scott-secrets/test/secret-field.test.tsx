import { afterEach, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import type { JsonValue } from "@get-bb/plugin-sdk/app";

installDom();
const jsdomWindow = window as unknown as { Event: typeof Event; MouseEvent: typeof MouseEvent };
Object.assign(globalThis, { Event: jsdomWindow.Event, MouseEvent: jsdomWindow.MouseEvent });
window.matchMedia ??= (query: string) =>
  ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }) as MediaQueryList;

// The per-field Paste button renders only where the clipboard can be read.
let clipboardText = "";
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: { readText: async () => clipboardText },
});

const { loadPluginApp, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { act, cleanup, fireEvent, waitFor } = await import("@testing-library/react");
const { SECRET_REQUEST_RENDERER, SUDO_REQUEST_RENDERER } = await import("../src/shared/schema.ts");
const captured = await loadPluginApp(() => import("../src/app/app.tsx"));

afterEach(cleanup);

function form(id: string, payload: JsonValue) {
  const registration = captured.pendingInteractions.find((entry) => entry.id === id);
  if (!registration) throw new Error(`no pending interaction ${id}`);
  return renderSlot(
    { component: registration.component },
    {
      interaction: {
        id: "int_1",
        threadId: "thr_1",
        title: "t",
        payload,
        createdAt: 0,
        expiresAt: null,
      },
      submit: async () => {},
      cancel: async () => {},
    },
    { pluginId: "scott-secrets" },
  );
}

const secretPayload = {
  purpose: "Verify the form",
  destination: { kind: "dotenv", path: "/tmp/x/.env" },
  fields: [{ name: "API_TOKEN", description: null }],
};

test("Paste and Show are icon buttons named for their field", () => {
  const slot = form(SECRET_REQUEST_RENDERER, secretPayload);
  for (const name of ["Paste API_TOKEN", "Show API_TOKEN"]) {
    const button = slot.getByRole("button", { name });
    // An icon, not a word: no visible text inside the button.
    expect(button.textContent?.trim()).toBe("");
    expect(button.querySelector("[aria-hidden=true], svg")).not.toBeNull();
  }
});

test("Show flips to Hide and unmasks the field", () => {
  const slot = form(SECRET_REQUEST_RENDERER, secretPayload);
  const input = slot.getByLabelText("API_TOKEN") as HTMLInputElement;
  expect(input.type).toBe("password");
  fireEvent.click(slot.getByRole("button", { name: "Show API_TOKEN" }));
  expect(input.type).toBe("text");
  const hide = slot.getByRole("button", { name: "Hide API_TOKEN" });
  expect(hide.textContent?.trim()).toBe("");
  fireEvent.click(hide);
  expect(input.type).toBe("password");
});

test("Paste fills the field from the clipboard on one line", async () => {
  clipboardText = "verify-value-1\n";
  const slot = form(SECRET_REQUEST_RENDERER, secretPayload);
  const input = slot.getByLabelText("API_TOKEN") as HTMLInputElement;
  await act(async () => {
    fireEvent.click(slot.getByRole("button", { name: "Paste API_TOKEN" }));
  });
  await waitFor(() => expect(input.value).toBe("verify-value-1"));
});

test("the sudo form's Show is an icon button too, with no Paste", () => {
  const slot = form(SUDO_REQUEST_RENDERER, {
    argv: ["id", "-u"],
    cwd: "/tmp",
    host: "test-host",
    purpose: null,
    cacheMinutes: 15,
  });
  const show = slot.getByRole("button", { name: "Show sudo password" });
  expect(show.textContent?.trim()).toBe("");
  expect(slot.queryByRole("button", { name: /^Paste/u })).toBeNull();
});
