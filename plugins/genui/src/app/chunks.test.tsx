// @vitest-environment jsdom
// Blocks whose code hasn't all arrived. Each test starts with no chunk loaded.
import { act, fireEvent, waitFor } from "@testing-library/react";
import type { ExperimentalCodeFenceRendererProps } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { stubPage } from "../../test/page";

type Props = ExperimentalCodeFenceRendererProps;
const slots: ReturnType<typeof renderSlot>[] = [];
beforeEach(() => {
  vi.resetModules();
  stubPage();
});
afterEach(() => {
  for (const slot of slots.splice(0)) slot.lifecycle.unmount();
  vi.doUnmock("./components/data/charts");
  vi.unstubAllGlobals();
});

const CHARTS = "./components/data/charts";
let messages = 0;

/** A ```ui block as bb mounts it, from the slot's own component. */
async function reply(code: string, status = "closed") {
  const { ReplyFence } = await import("./reply/reply");
  const message = { id: `m_${++messages}`, threadId: "thr_1", turnId: null, projectId: null };
  const props = (text: string, now: string) => ({
    message,
    code: text,
    status: now,
    language: "ui",
    index: 0,
    Original: () => <pre>{text}</pre>,
  });
  const mount = () => {
    const slot = renderSlot(
      { component: ReplyFence } as never,
      props(code, status) as never,
      {
        pluginId: "genui",
        sdk: {
          subscribe: () => () => {},
          threads: { conversationOutline: async () => ({ items: [], maxSeq: 0 }) },
        },
      } as never,
    );
    slots.push(slot);
    return slot;
  };
  const slot = mount();
  return {
    slot,
    mount,
    write: (text: string, now = "streaming") =>
      slot.lifecycle.rerender(<ReplyFence {...(props(text, now) as unknown as Props)} />),
  };
}

/** Charts whose code arrives when the test says. */
function heldCharts() {
  let arrive!: () => void;
  const gate = new Promise<void>((resolve) => (arrive = resolve));
  vi.doMock(CHARTS, async () => {
    await gate;
    return { Chart: () => <p>A chart</p> };
  });
  return () => act(async () => arrive());
}

it("has code for every component it names", async () => {
  const { CHUNK_OF, loadChunk } = await import("./chunks");
  for (const [name, chunk] of Object.entries(CHUNK_OF))
    expect(typeof (await loadChunk(chunk))[name as never], name).toBe("function");
}, 60_000);

it("reads the chunks a block needs off its text", async () => {
  const { chunksFor } = await import("./chunks");
  expect(chunksFor('Card("Load", [Table(["a"], []), Badge("ok")])', "ui")).toEqual([]);
  expect(
    chunksFor("Stack([Chart ([1]), Sparkline([1]), Slider($n), constructor(1)])", "ui"),
  ).toEqual(["charts", "inputs"]);
  expect(chunksFor("<p>Chart(1)</p>", "app")).toEqual(["app"]);
});

it("shows a finished block whole, once all of its code is here", async () => {
  const arrive = heldCharts();
  const { slot, mount } = await reply(
    'Card("Load", [Text("Requests"), Chart("bar", ["Mon", "Tue"], [1, 2])])',
  );
  const { loadChunk } = await import("./chunks");
  await act(async () => void (await loadChunk("reply")));
  expect(slot.container.textContent).toBe("");
  expect(slot.getByLabelText("Loading block")).not.toBeNull();
  await arrive();
  await slot.findByText("A chart");
  expect(slot.container.textContent).toContain("Requests");
  slot.lifecycle.unmount();
  expect(mount().container.textContent).toContain("A chart");
});

it("holds only a new component's place while a reply streams", async () => {
  const arrive = heldCharts();
  const { slot, write } = await reply('Input($name, label: "Name")', "streaming");
  const input = (await slot.findByRole("textbox")) as HTMLInputElement;
  fireEvent.change(input, { target: { value: "Ada" } });
  write('Input($name, label: "Name")\nChart("bar", ["Mon", "Tue"], [1, 2])\n');
  expect(await slot.findByLabelText("Loading Chart")).not.toBeNull();
  expect(slot.getByRole("textbox")).toBe(input);
  await arrive();
  await slot.findByText("A chart");
  expect(slot.getByRole("textbox")).toBe(input);
  expect(input.value).toBe("Ada");
});

it("offers a retry in place of a component whose code can't be fetched", async () => {
  let offline = true;
  const { loadChunk } = await import("./chunks");
  vi.doMock(CHARTS, () => {
    if (offline) throw new Error("Offline");
    return { Chart: () => <p>A chart</p> };
  });
  const { slot } = await reply(
    'Card("Load", [Text("Requests"), Chart("bar", ["Mon", "Tue"], [1, 2])])',
  );
  await act(async () => void (await loadChunk("reply")));
  expect((await slot.findByRole("alert")).textContent).toBe("Couldn’t load Chart.");
  expect(slot.container.textContent).toContain("Requests");
  offline = false;
  fireEvent.click(slot.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(slot.container.textContent).toContain("A chart"));
  expect(slot.queryByRole("alert")).toBeNull();
});

it("holds a review's shape while its code loads", async () => {
  vi.doMock("./components/media/VideoReview", () => new Promise(() => {}));
  const { slot, write } = await reply('Text("Before")', "streaming");
  await slot.findByText("Before");
  write('VideoReview([{name: "Orbit", after: "orbit.mp4", fps: 30}])\n');
  const review = await slot.findByLabelText("Loading the video review");
  expect(review.querySelector(".aspect-video")).not.toBeNull();
  expect(review.children).toHaveLength(3);
  vi.doUnmock("./components/media/VideoReview");
});
