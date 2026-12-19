// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useUploadSend } from "./useUploadSend";

const pending = ["one", "two"].map((id) => ({ id, file: new File([], id) }));
const items = pending.map(({ id }) => ({ name: id, path: "/" + id, type: "localFile" as const }));

function setup() {
  const submit = vi.fn();
  const props: Parameters<typeof useUploadSend>[0] = {
    draft: () => "thread 1, draft",
    ready: false,
    attachments: { pendingUploads: pending, isAttaching: true },
    submit,
  };
  const hook = renderHook(useUploadSend, { initialProps: props, reactStrictMode: true });
  act(() => hook.result.current.queue());
  const finish = () => hook.rerender({ ...props, ready: true, attachments: { items } });
  return { ...hook, props, finish, submit };
}

describe("send after upload", () => {
  it("waits for every upload and consumes the intent once", () => {
    const { rerender, props, finish, submit, result } = setup();
    rerender({
      ...props,
      attachments: {
        items: items.slice(0, 1),
        pendingUploads: pending.slice(1),
        isAttaching: true,
      },
    });
    expect(result.current.queued).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    finish();
    finish();
    expect(submit).toHaveBeenCalledOnce();
    expect(result.current.queued).toBe(false);
  });
  it.each(["error", "missing file", "edit", "switch", "new upload", "blocked"] as const)(
    "cancels on %s even if the draft recovers",
    (reason) => {
      const { rerender, props, finish, submit, result } = setup();
      const next = { ...props };
      switch (reason) {
        case "error":
          next.attachments = { items, error: "Upload failed" };
          next.ready = true;
          break;
        case "missing file":
          next.attachments = { items: items.slice(1) };
          next.ready = true;
          break;
        case "edit":
          next.draft = () => "thread 1, edited";
          break;
        case "switch":
          next.draft = () => "thread 2, draft";
          break;
        case "new upload":
          next.attachments = { pendingUploads: [{ id: "new", file: new File([], "one") }] };
          break;
        case "blocked":
          next.attachments = { items };
          break;
      }
      rerender(next);
      expect(result.current.queued).toBe(false);
      finish();
      expect(submit).not.toHaveBeenCalled();
    },
  );
  it("keeps a cancellation through completion", () => {
    const { result, finish, submit } = setup();
    act(() => result.current.cancel());
    finish();
    expect(submit).not.toHaveBeenCalled();
  });
});
