import { afterEach, expect, it, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { deferredEditor } from "./deferred-editor";
afterEach(cleanup);
const Input = ({ value }: { value: string; className?: string }) => (
  <input aria-label="Draft" defaultValue={value} />
);
it("keeps current drafts during loading and caches warm opens", async () => {
  let resolve!: (value: typeof Input) => void;
  const load = vi.fn(
    () =>
      new Promise<typeof Input>((done) => {
        resolve = done;
      }),
  );
  const Editor = deferredEditor(load);
  const view = render(<Editor value="old" />);
  expect(screen.getByRole("status").textContent).toContain("Loading");
  view.rerender(<Editor value="latest" />);
  await act(async () => resolve(Input));
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("latest");
  view.unmount();
  render(<Editor value="warm" />);
  expect(screen.queryByRole("status")).toBeNull();
  expect(load).toHaveBeenCalledTimes(1);
});
it("shimmers in the editor's own size, with its words for screen readers only", () => {
  const Editor = deferredEditor(() => new Promise<typeof Input>(() => {}));
  const { container } = render(<Editor value="" className="min-h-60 text-sm" />);
  expect(screen.getByText("Loading editor…").className).toContain("sr-only");
  const box = container.firstElementChild!;
  expect(box.className).toContain("min-h-60");
  expect(box.querySelector(".animate-pulse")).not.toBeNull();
});
it("retries rejected imports and safely completes after navigation away", async () => {
  const load = vi
    .fn<() => Promise<typeof Input>>()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(Input);
  const Editor = deferredEditor(load);
  render(<Editor value="draft" />);
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Retry" }).getAttribute("type")).toBe("button");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await act(async () => {});
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("draft");
  cleanup();
  let resolve!: (value: typeof Input) => void;
  const Later = deferredEditor(
    () =>
      new Promise<typeof Input>((done) => {
        resolve = done;
      }),
  );
  render(<Later value="leaving" />).unmount();
  await act(async () => resolve(Input));
  render(<Later value="returned" />);
  expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("returned");
});
