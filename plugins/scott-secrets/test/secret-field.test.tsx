import { afterEach, expect, test, vi } from "vite-plus/test";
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
const inputGroup = await import("@bb-plugins/ui/input-group");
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

/** The bb glyph a button draws, read from the host icon's `data-icon`. */
function glyph(button: HTMLElement): string | null {
  return button.querySelector("[data-icon]")?.getAttribute("data-icon") ?? null;
}

test("Paste and Show are icon buttons named for their field", () => {
  const slot = form(SECRET_REQUEST_RENDERER, secretPayload);
  const paste = slot.getByRole("button", { name: "Paste API_TOKEN" });
  const show = slot.getByRole("button", { name: "Show API_TOKEN" });
  // An icon, not a word: no visible text inside either button.
  expect(paste.textContent?.trim()).toBe("");
  expect(show.textContent?.trim()).toBe("");
  expect(glyph(paste)).toBe("scott-secrets/clipboard-paste");
  expect(glyph(show)).toBe("Eye");
});

test("Show flips to Hide, EyeOff and an unmasked field, and back", () => {
  const slot = form(SECRET_REQUEST_RENDERER, secretPayload);
  const input = slot.getByLabelText("API_TOKEN") as HTMLInputElement;
  expect(input.type).toBe("password");
  fireEvent.click(slot.getByRole("button", { name: "Show API_TOKEN" }));
  expect(input.type).toBe("text");
  const hide = slot.getByRole("button", { name: "Hide API_TOKEN" });
  expect(hide.textContent?.trim()).toBe("");
  expect(glyph(hide)).toBe("EyeOff");
  expect(slot.queryByRole("button", { name: "Show API_TOKEN" })).toBeNull();
  fireEvent.click(hide);
  expect(input.type).toBe("password");
  expect(glyph(slot.getByRole("button", { name: "Show API_TOKEN" }))).toBe("Eye");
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

test("editing and bulk paste render only the affected input groups", async () => {
  const renders = vi.spyOn(inputGroup, "InputGroup");
  try {
    const slot = form(SECRET_REQUEST_RENDERER, {
      ...secretPayload,
      fields: ["FIRST", "SECOND", "THIRD"].map((name) => ({ name, description: null })),
    });
    const first = slot.getByLabelText("FIRST");
    const second = slot.getByLabelText("SECOND");
    const third = slot.getByLabelText("THIRD");
    expect(renders).toHaveBeenCalledTimes(3);

    renders.mockClear();
    fireEvent.change(first, { target: { value: "one" } });
    expect(renders).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(first, { key: "Enter" });
    expect(document.activeElement).toBe(second);

    renders.mockClear();
    clipboardText = "SECOND=two\nTHIRD=three";
    await act(async () => {
      fireEvent.click(slot.getByText("Paste .env"));
    });
    expect(renders).toHaveBeenCalledTimes(2);
    expect(slot.getByDisplayValue("one")).toBe(first);
    expect(slot.getByDisplayValue("two")).toBe(second);
    expect(slot.getByDisplayValue("three")).toBe(third);
  } finally {
    renders.mockRestore();
  }
});

test("editing clears only that row's error and sending disables every row", () => {
  const slot = form(SECRET_REQUEST_RENDERER, {
    ...secretPayload,
    fields: ["FIRST", "SECOND"].map((name) => ({ name, description: null })),
  });
  const first = slot.getByLabelText("FIRST");
  const second = slot.getByLabelText("SECOND");
  const submit = slot.getByText("Add secrets");
  fireEvent.click(submit);
  expect(first.getAttribute("aria-invalid")).toBe("true");
  expect(second.getAttribute("aria-invalid")).toBe("true");

  fireEvent.change(first, { target: { value: "one" } });
  expect(first.getAttribute("aria-invalid")).toBe("false");
  expect(slot.getByRole("alert").textContent).toBe("Enter a value for SECOND.");
  fireEvent.change(second, { target: { value: "two" } });
  fireEvent.click(submit);
  expect(first.hasAttribute("disabled")).toBe(true);
  expect(second.hasAttribute("disabled")).toBe(true);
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
  expect(glyph(show)).toBe("Eye");
  expect(slot.queryByRole("button", { name: /^Paste/u })).toBeNull();
});

test("the destination names the machine only when --host picked it", () => {
  const plain = form(SECRET_REQUEST_RENDERER, secretPayload);
  expect(plain.getByText(/Secrets will be written directly to/u).textContent).toBe(
    "Secrets will be written directly to /tmp/x/.env",
  );
  cleanup();
  const named = form(SECRET_REQUEST_RENDERER, {
    ...secretPayload,
    destination: { kind: "dotenv", path: "/srv/app/.env", machine: "bee", machineId: "host_bee" },
  });
  expect(named.getByText(/Secrets will be written directly to/u).textContent).toBe(
    "Secrets will be written directly to bee (host_bee) at /srv/app/.env",
  );
});
