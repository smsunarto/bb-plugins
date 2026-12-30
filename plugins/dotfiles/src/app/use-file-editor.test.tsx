import { afterEach, test } from "vite-plus/test";
import assert from "node:assert/strict";
import { installDom } from "@bb-plugins/testing";

installDom();
const { act, fireEvent } = await import("@testing-library/react");
const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { queryClient } = await import("./query.ts");
const { useFileEditor } = await import("./use-file-editor.ts");

afterEach(() => queryClient.clear());

function Probe() {
  const editor = useFileEditor("host-a", ".dotfiles/mcp.json" as never);
  if (editor.status !== "ready") return <output>{editor.status}</output>;
  return (
    <>
      <output>{editor.dirty ? "dirty" : "clean"}</output>
      {editor.conflict && <span>conflict</span>}
      <span>{editor.content}</span>
      <button type="button" onClick={() => editor.setContent(`${editor.content}!`)}>
        Edit
      </button>
      <button type="button" onClick={editor.flush}>
        Save
      </button>
      <button type="button" onClick={editor.overwrite}>
        Overwrite
      </button>
      <button type="button" onClick={editor.reload}>
        Reload
      </button>
    </>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("the draft is dirty after an edit, clean once saved, and dirty again for an edit made mid-save", async () => {
  const saves: { content: string; reply: ReturnType<typeof deferred<unknown>> }[] = [];
  const slot = renderSlot(
    { component: Probe },
    {},
    {
      rpc: {
        readFile: () => ({ content: "a", sha256: "s0", headContent: null }),
        saveFile: ({ content }: { content: string }) => {
          const reply = deferred<unknown>();
          saves.push({ content, reply });
          return reply.promise;
        },
      } as never,
    },
  );
  const status = () => slot.container.querySelector("output")?.textContent;
  await slot.findByText("clean");

  fireEvent.click(slot.getByRole("button", { name: "Edit" }));
  assert.equal(status(), "dirty");

  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  await act(async () => {
    saves[0]!.reply.resolve({ outcome: "written", sha256: "s1", renderHint: false });
  });
  assert.equal(status(), "clean");

  // An edit while the save is out stays dirty after that save lands, until
  // the follow-up save writes it.
  fireEvent.click(slot.getByRole("button", { name: "Edit" }));
  fireEvent.click(slot.getByRole("button", { name: "Save" }));
  fireEvent.click(slot.getByRole("button", { name: "Edit" }));
  await act(async () => {
    saves[1]!.reply.resolve({ outcome: "written", sha256: "s2", renderHint: false });
  });
  assert.equal(saves[1]!.content, "a!!");
  assert.equal(status(), "dirty");
  await act(async () => {
    saves[2]!.reply.resolve({ outcome: "written", sha256: "s3", renderHint: false });
  });
  assert.equal(saves[2]!.content, "a!!!");
  assert.equal(status(), "clean");
  slot.unmount();
});

test("a restored draft can be revised and saved without restoring it again", async () => {
  window.sessionStorage.clear();
  let disk = "a";
  const rpc = {
    readFile: () => ({ content: disk, sha256: disk, headContent: null }),
    saveFile: ({ content }: { content: string }) => {
      if (content === "a!") throw new Error("offline");
      disk = content;
      return { outcome: "written", sha256: disk, renderHint: false };
    },
  } as never;
  const mount = () => renderSlot({ component: Probe }, {}, { rpc });
  const first = mount();
  await first.findByText("clean");
  fireEvent.click(first.getByText("Edit"));
  first.unmount();
  const second = mount();
  await second.findByText("dirty");
  fireEvent.click(second.getByText("Edit"));
  fireEvent.click(second.getByText("Save"));
  await second.findByText("clean");
  second.unmount();
  queryClient.clear();
  const third = mount();
  try {
    await third.findByText("clean");
    assert.ok(third.getByText("a!!"));
  } finally {
    third.unmount();
    window.sessionStorage.clear();
  }
});

for (const choice of ["Overwrite", "Reload"]) {
  test(
    "after a cold reopen the original revision still protects a conflicting draft until " + choice,
    async () => {
      window.sessionStorage.clear();
      let disk = "initial";
      let calls = 0;
      const rpc = {
        readFile: () => ({ content: disk, sha256: disk, headContent: null }),
        saveFile: ({ content, expectedSha256 }: { content: string; expectedSha256?: string }) => {
          calls++;
          if (expectedSha256 !== undefined && expectedSha256 !== disk)
            return { outcome: "conflict" };
          disk = content;
          return { outcome: "written", sha256: disk, renderHint: false };
        },
      } as never;
      const mount = () => {
        queryClient.clear();
        return renderSlot({ component: Probe }, {}, { rpc });
      };
      const first = mount();
      await first.findByText("clean");
      fireEvent.click(first.getByText("Edit"));
      disk = "another writer";
      await act(async () => first.unmount());
      const second = mount();
      await second.findByText("dirty");
      fireEvent.click(second.getByText("Save"));
      await act(async () => second.unmount());
      assert.equal(disk, "another writer");
      assert.equal(calls, 1);
      const third = mount();
      try {
        await third.findByText("conflict");
        assert.ok(third.getByText("initial!"));
        fireEvent.click(third.getByText(choice));
        await third.findByText("clean");
        assert.equal(disk, choice === "Overwrite" ? "initial!" : "another writer");
        assert.equal(window.sessionStorage.length, 0);
      } finally {
        third.unmount();
        window.sessionStorage.clear();
      }
    },
  );
}

test("a draft whose save fails on unmount comes back when the file reopens", async () => {
  window.sessionStorage.clear();
  const rpc = {
    readFile: () => ({ content: "a", sha256: "s0", headContent: null }),
    saveFile: () => Promise.reject(new Error("host unreachable")),
  } as never;
  const first = renderSlot({ component: Probe }, {}, { rpc });
  await first.findByText("clean");
  fireEvent.click(first.getByRole("button", { name: "Edit" }));
  await act(async () => {
    first.unmount();
    await Promise.resolve();
  });

  const second = renderSlot({ component: Probe }, {}, { rpc });
  // The restored draft differs from disk, so the editor opens dirty.
  await second.findByText("dirty");
  second.unmount();
  window.sessionStorage.clear();
});

for (const outcome of ["conflict", "offline", "followup", "written"]) {
  test("closing during a save preserves the last edit through " + outcome, async () => {
    window.sessionStorage.clear();
    const reply = deferred<void>();
    let disk = "a";
    const writes: string[] = [];
    const rpc = {
      readFile: () => ({ content: disk, sha256: disk, headContent: null }),
      saveFile: async ({ content }: { content: string }) => {
        writes.push(content);
        await reply.promise;
        if (outcome === "conflict") return { outcome: "conflict" };
        if (outcome === "offline" || writes.length > 1) throw new Error("offline");
        disk = content;
        return { outcome: "written", sha256: content, renderHint: false };
      },
    } as never;
    const first = renderSlot({ component: Probe }, {}, { rpc });
    await first.findByText("clean");
    fireEvent.click(first.getByText("Edit"));
    fireEvent.click(first.getByText("Save"));
    if (outcome === "followup") fireEvent.click(first.getByText("Edit"));
    first.unmount();
    await act(async () => {
      reply.resolve();
      await new Promise<void>((done) => setImmediate(done));
    });
    assert.deepEqual(writes, outcome === "followup" ? ["a!", "a!!"] : ["a!"]);
    queryClient.clear();
    const next = renderSlot({ component: Probe }, {}, { rpc });
    try {
      await next.findByText(outcome === "written" ? "clean" : "dirty");
      assert.ok(next.getByText(outcome === "followup" ? "a!!" : "a!"));
    } finally {
      next.unmount();
      window.sessionStorage.clear();
    }
  });
}
