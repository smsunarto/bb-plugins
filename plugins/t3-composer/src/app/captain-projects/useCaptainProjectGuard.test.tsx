// @vitest-environment jsdom
import { act, fireEvent, waitFor } from "@testing-library/react";
import type { ComposerSelection } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ComposerHandleProvider, usePickerComposer } from "../composer/composer-handle";
import { PERSONAL_PROJECT_ID } from "./hidden-projects";
import { moveOffHiddenProject, useCaptainProjectGuard } from "./useCaptainProjectGuard";
import { resetWindow } from "../../../test/reset-window";
import { shared } from "../window";

const CAPTAINS = "proj_captains";

/** Holds each project change until the test lets it land or be refused. */
const bb = vi.hoisted(() => ({ held: null as null | ((land: boolean) => void)[] }));
vi.mock("../composer/apply-selection", async (original) => {
  const real = await original<typeof import("../composer/apply-selection")>();
  const applySelection: typeof real.applySelection = async (composer, requested) => {
    const land = !bb.held || (await new Promise<boolean>((resolve) => bb.held!.push(resolve)));
    if (land) return real.applySelection(composer, requested);
    return { applied: { projectId: "proj_captains" }, error: "BB kept the current project." };
  };
  return { ...real, applySelection };
});

function Guarded() {
  useCaptainProjectGuard();
  const composer = usePickerComposer();
  return (
    <>
      <output data-testid="project">{composer.selection?.projectId ?? "none"}</output>
      <button type="button" onClick={() => void composer.setSelection({ projectId: CAPTAINS })}>
        Pick Captains
      </button>
      <button type="button" onClick={() => void composer.setSelection({ projectId: "proj_b" })}>
        Pick another
      </button>
      <button
        type="button"
        onClick={() => void composer.setSelection({ projectId: PERSONAL_PROJECT_ID })}
      >
        Pick personal
      </button>
    </>
  );
}

function render(
  projectId: string,
  homeProjects: () => { projectIds: string[] } | Promise<{ projectIds: string[] }>,
  scope: "new-thread" | "thread" = "new-thread",
) {
  return renderSlot(
    {
      component: () => (
        <ComposerHandleProvider>
          <Guarded />
        </ComposerHandleProvider>
      ),
    },
    {},
    {
      rpc: { homeProjects },
      composer: {
        scope:
          scope === "new-thread"
            ? { kind: "new-thread", projectId }
            : { kind: "thread", threadId: "t1", projectId: "p1", environmentId: null },
        selection: { projectId },
      },
    },
  );
}

const project = (slot: ReturnType<typeof render>) => slot.getByTestId("project").textContent;
const never = () => new Promise<never>(() => {});

beforeEach(() => {
  localStorage.clear();
  resetWindow();
});

describe("useCaptainProjectGuard", () => {
  it("moves a new thread remembered on Captains to the personal project", async () => {
    const slot = render(CAPTAINS, () => ({ projectIds: [CAPTAINS] }));
    try {
      await waitFor(() => expect(project(slot)).toBe(PERSONAL_PROJECT_ID));
      expect(shared.hiddenProjects.ids()).toEqual([CAPTAINS]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("moves off Captains from the cached ids before Captain answers", async () => {
    shared.hiddenProjects.publish([CAPTAINS]);
    resetWindow();
    const slot = render(CAPTAINS, never);
    try {
      await waitFor(() => expect(project(slot)).toBe(PERSONAL_PROJECT_ID));
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("moves back once the answer says the project it left is no Captain's home", async () => {
    shared.hiddenProjects.publish([CAPTAINS]);
    resetWindow();
    let answer!: (value: { projectIds: string[] }) => void;
    const slot = render(CAPTAINS, () => new Promise((resolve) => (answer = resolve)));
    try {
      await waitFor(() => expect(project(slot)).toBe(PERSONAL_PROJECT_ID));
      await act(async () => answer({ projectIds: [] }));
      await waitFor(() => expect(project(slot)).toBe(CAPTAINS));
      // It moves back once: the project it had moved to can still be picked by hand.
      fireEvent.click(slot.getByRole("button", { name: "Pick personal" }));
      await waitFor(() => expect(project(slot)).toBe(PERSONAL_PROJECT_ID));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(project(slot)).toBe(PERSONAL_PROJECT_ID);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("stays on a project picked by hand before that answer", async () => {
    shared.hiddenProjects.publish([CAPTAINS]);
    resetWindow();
    let answer!: (value: { projectIds: string[] }) => void;
    const slot = render(CAPTAINS, () => new Promise((resolve) => (answer = resolve)));
    try {
      await waitFor(() => expect(project(slot)).toBe(PERSONAL_PROJECT_ID));
      fireEvent.click(slot.getByRole("button", { name: "Pick another" }));
      await waitFor(() => expect(project(slot)).toBe("proj_b"));
      await act(async () => answer({ projectIds: [] }));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(project(slot)).toBe("proj_b");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it.each([
    ["lands", true],
    ["is refused", false],
  ])("ends where it was when the answer comes first and the cached move %s", async (_, lands) => {
    shared.hiddenProjects.publish([CAPTAINS]);
    resetWindow();
    bb.held = [];
    const slot = render(CAPTAINS, () => ({ projectIds: [] }));
    try {
      await waitFor(() => expect(shared.hiddenProjects.ids()).toEqual([]));
      expect(project(slot)).toBe(CAPTAINS);
      const [move] = bb.held;
      bb.held = null;
      await act(async () => move!(lands));
      await waitFor(() => expect(project(slot)).toBe(CAPTAINS));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(project(slot)).toBe(CAPTAINS);
      // Picked by hand from here on, so it stays.
      fireEvent.click(slot.getByRole("button", { name: "Pick personal" }));
      await waitFor(() => expect(project(slot)).toBe(PERSONAL_PROJECT_ID));
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(project(slot)).toBe(PERSONAL_PROJECT_ID);
    } finally {
      bb.held = null;
      slot.lifecycle.unmount();
    }
  });

  it("keeps the cached ids when Captain's read fails", async () => {
    shared.hiddenProjects.publish([CAPTAINS]);
    resetWindow();
    const slot = render(CAPTAINS, () => {
      throw new Error("plugin captain is not installed");
    });
    try {
      await waitFor(() => expect(slot.inspection.rpcCalls.length).toBeGreaterThan(0));
      await waitFor(() => expect(project(slot)).toBe(PERSONAL_PROJECT_ID));
      expect(shared.hiddenProjects.ids()).toEqual([CAPTAINS]);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("returns a hand pick of Captains to the project the composer was on", async () => {
    const slot = render("proj_a", () => ({ projectIds: [CAPTAINS] }));
    try {
      await waitFor(() => expect(shared.hiddenProjects.ids()).toEqual([CAPTAINS]));
      fireEvent.click(slot.getByRole("button", { name: "Pick Captains" }));
      await waitFor(() =>
        expect(slot.inspection.composer.selections.map((s) => s.projectId)).toEqual([
          CAPTAINS,
          "proj_a",
        ]),
      );
      expect(project(slot)).toBe("proj_a");
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("hides and moves nothing when Captain does not answer and nothing is cached", async () => {
    const slot = render(CAPTAINS, () => {
      throw new Error("plugin captain is not installed");
    });
    try {
      await waitFor(() => expect(slot.inspection.rpcCalls.length).toBeGreaterThan(0));
      expect(shared.hiddenProjects.ids()).toEqual([]);
      expect(project(slot)).toBe(CAPTAINS);
    } finally {
      slot.lifecycle.unmount();
    }
  });

  it("asks Captain only once the composer is a new-thread composer", async () => {
    const slot = render(CAPTAINS, () => ({ projectIds: [CAPTAINS] }), "thread");
    try {
      await act(async () => {});
      expect(slot.inspection.rpcCalls).toHaveLength(0);
      await slot.behavior.setComposerScope({ kind: "new-thread", projectId: CAPTAINS });
      await waitFor(() => expect(slot.inspection.rpcCalls).toHaveLength(1));
    } finally {
      slot.lifecycle.unmount();
    }
  });
});

describe("moveOffHiddenProject", () => {
  /** A composer that refuses project changes `refusals` times, as BB does mid-upload. */
  function refusingComposer(refusals: number) {
    let projectId = CAPTAINS;
    const setSelection = vi.fn(async (selection: ComposerSelection) => {
      if (setSelection.mock.calls.length > refusals && selection.projectId) {
        projectId = selection.projectId;
      }
      return { projectId };
    });
    return { setSelection };
  }
  const isHidden = (id: string) => id === CAPTAINS;

  it("retries a refused move until BB applies it", async () => {
    const composer = refusingComposer(2);
    await moveOffHiddenProject(composer, "proj_a", isHidden, new AbortController().signal, {
      retryMs: 0,
    });
    expect(composer.setSelection).toHaveBeenCalledTimes(3);
  });

  it("gives up after its attempts", async () => {
    const composer = refusingComposer(99);
    await moveOffHiddenProject(composer, "proj_a", isHidden, new AbortController().signal, {
      attempts: 4,
      retryMs: 0,
    });
    expect(composer.setSelection).toHaveBeenCalledTimes(4);
  });

  it("stops retrying once aborted", async () => {
    const composer = refusingComposer(99);
    const controller = new AbortController();
    const moving = moveOffHiddenProject(composer, "proj_a", isHidden, controller.signal, {
      retryMs: 10_000,
    });
    await waitFor(() => expect(composer.setSelection).toHaveBeenCalledTimes(1));
    controller.abort();
    await moving;
    expect(composer.setSelection).toHaveBeenCalledTimes(1);
  });
});
