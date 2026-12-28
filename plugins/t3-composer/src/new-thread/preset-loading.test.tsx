// @vitest-environment jsdom
// The New thread presets before their settings and lists have loaded, on a phone's page.
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { failedRead, mountUnanswered } from "@bb-plugins/testing/unanswered";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useContext, useEffect, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { stubMatchMedia } from "../../test-setup";
import { bbWorld } from "../../test/bb-composer";
import { ComposerHandleProvider, usePickerComposer } from "../composer-handle";
import { resetMachineDataForTest, useHeldPlaces } from "../machine-picker/machine-data";
import { PopupComposer } from "./overlay";
import { PagePresets } from "./page-presets";

const settings = vi.hoisted(() => ({
  state: { values: undefined, isLoading: true } as {
    values: Record<string, string> | undefined;
    isLoading: boolean;
  },
}));
vi.mock("@get-bb/plugin-sdk/app", async (original) => ({
  ...(await original<typeof import("@get-bb/plugin-sdk/app")>()),
  useSettings: () => settings.state,
}));

const presets = ["one", "two", "three"].map((id, index) => ({
  id,
  label: `Preset ${id}`,
  icon: "Code",
  projectId: ["proj_code", "proj_dotfiles", "proj_mac"][index],
}));

function Page({ children }: { children?: ReactNode }) {
  const composer = usePickerComposer();
  const handle = useContext(PopupComposer);
  useHeldPlaces(() => {});
  useEffect(() => {
    if (handle) Object.assign(handle, { current: composer });
  });
  return (
    <>
      {children}
      <output data-testid="project">{composer.selection?.projectId}</output>
      <button onClick={() => void composer.setSelection({ projectId: "proj_hand" })}>
        Pick a project
      </button>
    </>
  );
}
const PAGE = {
  component: () => (
    <ComposerHandleProvider>
      <PagePresets disabled={false}>{(slot) => <Page>{slot}</Page>}</PagePresets>
    </ComposerHandleProvider>
  ),
};
const composer = {
  scope: { kind: "new-thread" as const, projectId: "p" },
  selection: { projectId: "p" },
};
const open = (projects: () => Promise<unknown>) =>
  renderSlot(PAGE as never, {}, {
    composer,
    sdk: {
      projects: { list: projects },
      hosts: { list: async () => bbWorld().hosts },
      subscribe: () => () => {},
    },
  } as never);
const project = () => screen.getByTestId("project").textContent;
const loaded = () => {
  settings.state = { values: { newThreadPresets: JSON.stringify(presets) }, isLoading: false };
};

beforeAll(() => import("./preset-picker"));
beforeEach(() => {
  stubMatchMedia((query) => /max-width|coarse/.test(query));
  resetMachineDataForTest();
  settings.state = { values: undefined, isLoading: true };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("draws three pills and no preset of its own before the settings answer", async () => {
  const slot = await mountUnanswered(renderSlot, PAGE, {}, { composer });
  expect(slot.container.querySelectorAll(".animate-pulse")).toHaveLength(3);
  expect(screen.queryByRole("group", { name: "Thread preset" })).toBeNull();
});

it("draws the same three pills on a phone before the picker's own code has loaded", () => {
  loaded();
  const slot = open(async () => bbWorld().projects);
  expect(slot.container.querySelectorAll(".animate-pulse.h-11.w-20")).toHaveLength(3);
});

it("offers no preset when the settings could not be read", async () => {
  settings.state = { values: undefined, isLoading: false };
  const slot = open(async () => bbWorld().projects);
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(slot.container.querySelector(".animate-pulse")).toBeNull();
  expect(screen.queryByRole("group", { name: "Thread preset" })).toBeNull();
  expect(screen.queryByRole("button", { name: /Preset/ })).toBeNull();
});

it("applies a preset clicked before the projects have loaded, once they have", async () => {
  loaded();
  let answer!: () => void;
  open(() => new Promise((resolve) => (answer = () => resolve(bbWorld().projects))));
  fireEvent.click(await screen.findByRole("button", { name: "Preset two" }));
  await act(async () => {});
  expect(project()).toBe("p");
  await act(async () => answer());
  await waitFor(() => expect(project()).toBe("proj_dotfiles"));
});

it("leaves a project picked after that click alone", async () => {
  loaded();
  let answer!: () => void;
  open(() => new Promise((resolve) => (answer = () => resolve(bbWorld().projects))));
  fireEvent.click(await screen.findByRole("button", { name: "Preset two" }));
  await act(async () => {});
  fireEvent.click(screen.getByText("Pick a project"));
  await waitFor(() => expect(project()).toBe("proj_hand"));
  await act(async () => answer());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(project()).toBe("proj_hand");
});

it("applies a preset clicked on return to the window, while the lists are read again", async () => {
  loaded();
  const projects = vi.fn(async () => bbWorld().projects as unknown);
  open(projects);
  const button = await screen.findByRole("button", { name: "Preset two" });
  await waitFor(() => expect(projects).toHaveBeenCalled());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  projects.mockImplementation(() => new Promise(() => {}));
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect((button as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(button);
  await waitFor(() => expect(project()).toBe("proj_dotfiles"));
});

it("says the projects could not be read, and Retry takes that down", async () => {
  loaded();
  const { read, retry } = failedRead();
  const slot = open(read);
  await screen.findByText("Couldn't load your projects.");
  await retry(slot.container);
  expect(await screen.findByRole("button", { name: "Preset two" })).toBeTruthy();
});
