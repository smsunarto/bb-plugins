// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { ExperimentalCodeFenceRendererProps } from "@get-bb/plugin-sdk/app";
import { ReplyDirective, ReplyFence } from "./reply";
import { rememberHeight } from "./reservedHeight";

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
  const first = render(reply("initial"));
  const stored = render(
    <ReplyDirective
      attributes={{ id: "storage001" }}
      source=""
      message={message}
      openWorkspaceFile={null}
    />,
  );
  expect(first.container.querySelector<HTMLElement>(".animate-pulse")?.style.height).toBe("431px");
  expect(stored.container.querySelector<HTMLElement>(".animate-pulse")?.style.height).toBe("285px");
  const own = render(
    <ReplyDirective
      attributes={{ id: "storage002" }}
      source=""
      message={message}
      openWorkspaceFile={null}
    />,
  );
  expect(own.container.querySelector<HTMLElement>(".animate-pulse")?.style.height).toBe("333px");
  own.unmount();
  const retry = await first.findByRole("button", { name: "Retry" });
  stored.unmount();
  first.rerender(reply("latest"));
  vi.doMock("./renderers", () => ({ Fence, Directive }));
  fireEvent.click(retry);
  expect(first.container.querySelector(".animate-pulse")).not.toBeNull();
  await act(async () => {});
  await first.findByText("latest");
  first.unmount();
  const warm = render(reply("warm"));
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
