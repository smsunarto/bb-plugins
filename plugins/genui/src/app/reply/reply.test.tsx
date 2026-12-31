// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ExperimentalCodeFenceRendererProps } from "@get-bb/plugin-sdk/app";
import { ReplyDirective, ReplyFence } from "./reply";
import { rememberHeight } from "../block/reservedHeight";

const message = { id: "m_1", threadId: "thr_1", turnId: null, projectId: null };
const props = { message, language: "ui", index: 2, Original: () => <pre>Original</pre> };
const Fence = ({ code }: ExperimentalCodeFenceRendererProps) => <div>{code}</div>;
const Directive = () => <div>Stored</div>;

afterEach(() => {
  cleanup();
  vi.doUnmock("./renderers");
});

it("never runs an interrupted HTML fence while the renderer is cold", () => {
  const slot = render(<ReplyFence {...props} language="app" code="incomplete" status="unclosed" />);
  expect(slot.container.textContent).toBe("Original");
});

it("holds both saved heights on first load, retries with the latest text and remounts synchronously", async () => {
  vi.doMock("./renderers", () => {
    throw new Error("Unavailable");
  });
  rememberHeight("bb.genui.state:m_1#ui#2", 720, 431);
  rememberHeight("bb.genui.state:storage001", 720, 285);
  rememberHeight("bb.genui.state:m_1#storage002", 720, 333);
  const reply = (code: string) => <ReplyFence {...props} status="closed" code={code} />;
  // By its own component, so a rerender keeps the block.
  const mount = (ui: ReactElement) =>
    renderSlot({ component: ui.type } as never, ui.props as never);
  const first = mount(reply("initial"));
  const stored = mount(
    <ReplyDirective
      attributes={{ id: "storage001" }}
      source=""
      message={message}
      openWorkspaceFile={null}
    />,
  );
  expect(first.container.querySelector<HTMLElement>(".animate-pulse")?.style.height).toBe("431px");
  expect(stored.container.querySelector<HTMLElement>(".animate-pulse")?.style.height).toBe("285px");
  const own = mount(
    <ReplyDirective
      attributes={{ id: "storage002" }}
      source=""
      message={message}
      openWorkspaceFile={null}
    />,
  );
  expect(own.container.querySelector<HTMLElement>(".animate-pulse")?.style.height).toBe("333px");
  own.lifecycle.unmount();
  const retry = await first.findByRole("button", { name: "Retry" });
  stored.lifecycle.unmount();
  first.lifecycle.rerender(reply("latest"));
  expect(first.getByRole("button", { name: "Retry" })).toBe(retry);
  vi.doMock("./renderers", () => ({ Fence, Directive }));
  fireEvent.click(retry);
  expect(first.container.querySelector(".animate-pulse")).not.toBeNull();
  await act(async () => {});
  await first.findByText("latest");
  first.lifecycle.unmount();
  const warm = mount(reply("warm"));
  expect(warm.container.textContent).toBe("warm");
});

it("keeps a ::ui line's place unchanged from its code loading to its UI loading", async () => {
  vi.resetModules();
  const cold = await import("./reply");
  const { UiDirective } = await import("./UiDirective");
  const line = { attributes: { id: "storage003" }, source: "", message, openWorkspaceFile: null };
  const slot = (component: object) =>
    renderSlot(
      { component } as never,
      line as never,
      { rpc: { get_ui: () => new Promise(() => {}) } } as never,
    );
  const boxes = [cold.ReplyDirective, UiDirective].map((component) => {
    const { container } = slot(component);
    const box = container.querySelector<HTMLElement>(".animate-pulse")!;
    return [box.className, box.style.height, box.getAttribute("aria-label")];
  });
  expect(boxes[0]).toEqual(boxes[1]);
});

it("holds still while its code loads when the Animations setting is off", async () => {
  localStorage.setItem("bb.genui.animationsOff", "1");
  vi.resetModules();
  vi.doMock("./renderers", () => new Promise(() => {}));
  const cold = await import("./reply");
  const line = { attributes: { id: "storage004" }, source: "", message, openWorkspaceFile: null };
  const fence = { ...props, status: "closed", code: "" };
  for (const [component, slotProps] of [
    [cold.ReplyDirective, line],
    [cold.ReplyFence, fence],
  ]) {
    const { container } = renderSlot({ component } as never, slotProps as never);
    expect(container.querySelector('[data-genui-motion="off"].animate-pulse')).not.toBeNull();
  }
  localStorage.clear();
});
