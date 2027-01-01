// @vitest-environment jsdom
// The New thread presets before their settings and lists have loaded, on a phone's page.
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { useContext, useEffect, type ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import { stubMatchMedia } from "../../../test-setup";
import { bbWorld } from "../../../test/bb-composer";
import { ComposerHandleProvider, usePickerComposer } from "../composer/composer-handle";
import { useHeldPlaces } from "../machine-picker/machine-data";
import { PopupComposer } from "./context";
import { PagePresets } from "./page-presets";
import { resetWindow } from "../../../test/reset-window";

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
const open = (projects: () => Promise<unknown>, hosts?: () => Promise<unknown>) =>
  renderSlot(PAGE as never, {}, {
    composer,
    sdk: {
      projects: { list: projects },
      hosts: { list: hosts ?? (async () => bbWorld().hosts) },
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
  resetWindow();
  settings.state = { values: undefined, isLoading: true };
});
afterEach(async () => {
  cleanup();
  // The reads a test held fail now, before the next one starts afresh.
  await new Promise((resolve) => setTimeout(resolve, 20));
  vi.unstubAllGlobals();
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

it("offers Retry when a preset needs a newer list than the one on hand, and that read fails", async () => {
  loaded();
  const projects = vi.fn(async () => bbWorld().projects.slice(0, 1) as unknown);
  open(projects);
  const button = await screen.findByRole("button", { name: "Preset two" });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  let fail!: () => void;
  projects.mockImplementation(
    () => new Promise((_, reject) => (fail = () => reject(new Error("BB is offline")))),
  );
  await act(async () => window.dispatchEvent(new Event("focus")));
  fireEvent.click(button);
  await act(async () => fail());
  expect((await screen.findByRole("alert")).textContent).toBe("Couldn't load your projects.");
  expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
});

it("keeps the presets when a refresh fails after Retry has read the lists", async () => {
  loaded();
  let answer!: (projects?: unknown) => void;
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  open(
    () =>
      new Promise((resolve, reject) => {
        answer = (projects) => (projects ? resolve(projects) : reject(new Error("BB is offline")));
      }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Preset two" }));
  await act(async () => answer());
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await settle();
  await act(async () => answer(bbWorld().projects));
  await settle();
  await act(async () => window.dispatchEvent(new Event("focus")));
  await act(async () => answer());
  await settle();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByRole("button", { name: "Preset two" })).toBeTruthy();
});
