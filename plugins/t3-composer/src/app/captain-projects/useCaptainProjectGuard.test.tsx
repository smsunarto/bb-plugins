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

beforeEach(() => {
  localStorage.clear();
  resetWindow();
});

describe("useCaptainProjectGuard", () => {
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
