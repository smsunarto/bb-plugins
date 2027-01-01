import { afterEach, expect, it, vi } from "vite-plus/test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { deferredEditor } from "./deferred-editor";
afterEach(cleanup);
const Input = ({ value }: { value: string; className?: string }) => (
  <input aria-label="Draft" defaultValue={value} />
);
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
