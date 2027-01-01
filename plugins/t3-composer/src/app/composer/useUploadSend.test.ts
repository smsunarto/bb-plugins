// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { useUploadSend } from "./useUploadSend";

const pending = ["one", "two"].map((id) => ({ id, file: new File([], id) }));
const items = pending.map(({ id }) => ({ name: id, path: "/" + id, type: "localFile" as const }));
type Attachments = Parameters<typeof useUploadSend>[0];
const uploading: Attachments = { pendingUploads: pending, isAttaching: true };
const halfway: Attachments = {
  items: items.slice(0, 1),
  pendingUploads: pending.slice(1),
  isAttaching: true,
};

function setup(attachments: Attachments = uploading) {
  const submit = vi.fn();
  const hook = renderHook(({ state, key }) => useUploadSend(state, () => key, submit), {
    initialProps: { state: attachments, key: "thread 1, draft" },
    reactStrictMode: true,
  });
  const queue = () => act(() => hook.result.current.queue(false));
  const update = (state: Attachments, key = "thread 1, draft") => hook.rerender({ state, key });
  queue();
  return { ...hook, queue, update, submit };
}

describe("send after upload", () => {
  it("waits for the host to settle, then sends once", async () => {
    const { update, submit, result } = setup();
    update(halfway);
    update({ items, isAttaching: true });
    expect(result.current.queued).toBe(true);
    update({ items });
    expect(submit).not.toHaveBeenCalled();
    await act(async () => {});
    update({ items });
    expect(submit).toHaveBeenCalledOnce();
    expect(result.current.queued).toBe(false);
  });
  it("cancels if an existing file is replaced before the upload drains, even with the same name", async () => {
    const { update, result, submit } = setup(halfway);
    const replacement = [{ ...items[0]!, path: "/replacement" }];
    update({ ...halfway, items: replacement });
    expect(result.current.queued).toBe(false);
    update({ items: [...replacement, ...items.slice(1)] });
    await act(async () => {});
    expect(submit).not.toHaveBeenCalled();
  });
  it.each(["new-id", "reused-id"])(
    "cancels on a pending replacement with the same count (%s)",
    async (mode) => {
      const { update, result, submit } = setup(halfway);
      update({
        ...halfway,
        pendingUploads: [{ id: mode === "new-id" ? "other" : "two", file: new File([], "two") }],
      });
      expect(result.current.queued).toBe(false);
      update({ items });
      await act(async () => {});
      expect(submit).not.toHaveBeenCalled();
    },
  );
  it("drops the old intent but accepts a fresh Enter after remount", async () => {
    const first = setup();
    first.unmount();
    const next = setup(halfway);
    next.update({ items });
    await act(async () => {});
    expect(first.submit).not.toHaveBeenCalled();
    expect(next.submit).toHaveBeenCalledOnce();
  });
  it.each([true, false])(
    "sends only the remaining file after removal when requeued=%s",
    async (requeue) => {
      const { update, result, queue, submit } = setup(halfway);
      act(() => result.current.cancel());
      update({ ...halfway, items: [] });
      if (requeue) queue();
      update({ items: items.slice(1) });
      await act(async () => {});
      expect(submit).toHaveBeenCalledTimes(requeue ? 1 : 0);
    },
  );
  it.each(["error", "missing file", "edit", "switch", "cancel", "changed attachments"] as const)(
    "cancels on %s even if the draft recovers",
    async (reason) => {
      const { update, result, submit } = setup();
      update({ items: reason === "missing file" ? items.slice(1) : items });
      switch (reason) {
        case "error":
          update({ items, error: "Upload failed" });
          break;
        case "changed attachments":
          update({ items: items.map((item) => ({ ...item, path: item.path + "-other" })) });
          break;
        case "edit":
          update({ items }, "thread 1, edited");
          break;
        case "switch":
          update({ items }, "thread 2, draft");
          break;
        case "cancel":
          act(() => result.current.cancel());
          break;
      }
      await act(async () => {});
      expect(result.current.queued).toBe(false);
      update({ items });
      expect(submit).not.toHaveBeenCalled();
    },
  );
});
