// @vitest-environment jsdom
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  bb,
  openThread,
  pick,
  publish,
  renderControl,
  resetFakeComposer,
  setCeiling,
  trigger,
  setControl,
} from "../test/permission-test-composer";
import { forgetAllPermissionModes, keptPermissionMode } from "./thread-permission-picks";

vi.mock(
  "./app/composer/composer-handle",
  async () => (await import("../test/permission-test-composer")).composerHandleMock,
);
vi.mock(
  "./app/model-picker/catalog",
  async () => (await import("../test/permission-test-composer")).catalogMock,
);
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const { fakeSdk } = await import("../test/permission-test-composer");
  const sdk = fakeSdk();
  return {
    ...(await importOriginal<typeof import("@get-bb/plugin-sdk/app")>()),
    useSdk: () => sdk,
  };
});

setControl((await import("./app/composer/ComposerPermissionControl")).ComposerPermissionControl);

const REFUSED = "BB kept the current permission mode.";

describe("useKeptPermissionMode", () => {
  beforeEach(() => resetFakeComposer());
  afterEach(() => {
    cleanup();
    forgetAllPermissionModes();
  });

  it("settles a kept pick under a machine limit lowered while away", async () => {
    renderControl();
    await pick(/Full Access/);
    await waitFor(() => expect(trigger().textContent).toContain("Full Access"));

    openThread("b");
    setCeiling("accept-edits");
    openThread("a");
    await waitFor(() => expect(trigger().textContent).toContain("Accept Edits"));
  });

  it("keeps a mode chosen while the connection was down, and drops older ones", async () => {
    openThread("b");
    renderControl();
    await pick(/Accept Edits/);
    await waitFor(() => expect(keptPermissionMode("b")).toBe("accept-edits"));

    openThread("a");
    act(() => bb.connection?.("disconnected"));
    await pick(/Full Access/);
    await waitFor(() => expect(trigger().textContent).toContain("Full Access"));
    // BB retries with backoff before it reconnects.
    act(() => bb.connection?.("connecting"));
    act(() => bb.connection?.("disconnected"));
    act(() => bb.connection?.("connected"));

    expect(keptPermissionMode("b")).toBeUndefined();
    openThread("b");
    openThread("a");
    await waitFor(() => expect(trigger().textContent).toContain("Full Access"));
  });

  it("keeps a mode chosen before the machine's limit arrives", async () => {
    renderControl();
    await pick(/Full Access/);
    await waitFor(() => expect(trigger().textContent).toContain("Full Access"));

    openThread("b");
    bb.machineKnown = false;
    openThread("a");
    await act(() => bb.composer!.setSelection({ permissionMode: "accept-edits" }));
    act(() => {
      bb.machineKnown = true;
      publish();
    });
    await act(async () => {});
    expect(trigger().textContent).toContain("Accept Edits");
    expect(keptPermissionMode("a")).toBe("accept-edits");
  });

  it("keeps no pick BB refused", async () => {
    bb.refuses.add("full");
    renderControl();
    await pick(/Full Access/);
    await screen.findByText(REFUSED);
    expect(keptPermissionMode("a")).toBeUndefined();
  });

  it("forgets a thread's pick once BB deletes the thread", async () => {
    renderControl();
    await pick(/Full Access/);
    await waitFor(() => expect(keptPermissionMode("a")).toBe("full"));

    act(() => bb.deleted.get("a")?.());
    expect(keptPermissionMode("a")).toBeUndefined();
  });
});
