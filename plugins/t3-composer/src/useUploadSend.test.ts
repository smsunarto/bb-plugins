// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useUploadSend } from "./useUploadSend";

const pending = ["one", "two"].map((id) => ({ id, file: new File([], id) }));
const items = pending.map(({ id }) => ({ name: id, path: "/" + id, type: "localFile" as const }));

function setup(upload = Promise.resolve(items)) {
  const submit = vi.fn();
  const draft = () => "thread 1, draft";
  const attachments: Parameters<typeof useUploadSend>[0] = {
    pendingUploads: pending,
    isAttaching: true,
  };
  const hook = renderHook(
    (props: { attachments: Parameters<typeof useUploadSend>[0]; draft: () => string }) =>
      useUploadSend(props.attachments, props.draft, submit),
    { initialProps: { draft, attachments }, reactStrictMode: true },
  );
  act(() => {
    hook.result.current.track(upload, 2);
    hook.result.current.queue(false);
  });
  const finish = () => hook.rerender({ draft, attachments: { items } });
  return { ...hook, draft, attachments, finish, submit, upload };
}

describe("send after upload", () => {
  it("waits for the batch and its draft update, then consumes the intent once", async () => {
    const { rerender, draft, finish, submit, result, upload } = setup();
    rerender({
      draft,
      attachments: {
        items: items.slice(0, 1),
        pendingUploads: pending.slice(1),
        isAttaching: true,
      },
    });
    await act(async () => {
      await upload.catch(() => undefined);
    });
    expect(result.current.queued).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    finish();
    finish();
    expect(submit).toHaveBeenCalledOnce();
    expect(result.current.queued).toBe(false);
  });
  it.each([
    "error",
    "missing file",
    "edit",
    "switch",
    "new upload",
    "reject",
    "cancel",
    "wrong path",
  ] as const)("cancels on %s even if the draft recovers", async (reason) => {
    const { rerender, draft, attachments, finish, submit, result, upload } = setup(
      reason === "reject" ? Promise.reject(new Error("offline")) : Promise.resolve(items),
    );
    switch (reason) {
      case "error":
        rerender({ draft, attachments: { items, error: "Upload failed" } });
        break;
      case "missing file":
        rerender({ draft, attachments: { items: items.slice(1) } });
        break;
      case "wrong path":
        rerender({
          draft,
          attachments: { items: items.map((item) => ({ ...item, path: item.path + "-other" })) },
        });
        break;
      case "edit":
        rerender({ draft: () => "thread 1, edited", attachments });
        break;
      case "switch":
        rerender({ draft: () => "thread 2, draft", attachments });
        break;
      case "new upload":
        act(() => result.current.track(Promise.resolve(items), 2));
        break;
      case "cancel":
        act(() => result.current.cancel());
        break;
    }
    await act(async () => {
      await upload.catch(() => undefined);
    });
    expect(result.current.queued).toBe(false);
    finish();
    expect(submit).not.toHaveBeenCalled();
  });
});
