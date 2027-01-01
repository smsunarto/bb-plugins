import { test, vi } from "vite-plus/test";
import assert from "node:assert/strict";
import { installDom } from "@bb-plugins/testing";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { Profiler, useState } from "react";

installDom();
// jsdom has no layout engine. CodeMirror asks ranges for geometry.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect = () => new DOMRect();
const { act, fireEvent } = await import("@testing-library/react");
const { installTestPluginRuntime, renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
installTestPluginRuntime();
const { WorkingFileEditor } = await import("./working-file-editor.tsx");

test("a controlled edit serializes once and a reload replaces the draft without echoing", async () => {
  const changes: string[] = [];
  function Controlled() {
    const [value, set] = useState("a\r\nb");
    return (
      <>
        <button type="button" onClick={() => set("disk\r\ncopy")}>
          Reload
        </button>
        <WorkingFileEditor
          path="sample.txt"
          value={value}
          onChange={(next) => {
            changes.push(next);
            set(next);
          }}
          onSave={() => {}}
        />
      </>
    );
  }
  const slot = renderSlot({ component: Controlled }, {});
  const editor = EditorView.findFromDOM(
    await slot.findByRole("textbox", { name: "Edit sample.txt" }),
  );
  assert.ok(editor);
  const slices = vi.spyOn(EditorState.prototype, "sliceDoc");
  try {
    await act(async () => editor.dispatch({ changes: { from: 0, insert: "new " } }));
    assert.equal(slices.mock.calls.filter((args) => args.length === 0).length, 1);
    fireEvent.click(slot.getByText("Reload"));
    assert.equal(editor.state.sliceDoc(), "disk\r\ncopy");
    assert.deepEqual(changes, ["new a\r\nb"]);
  } finally {
    slices.mockRestore();
    slot.unmount();
  }
});

test("typing in Source needs one commit per further edit and Diff shows the latest draft", async () => {
  const { FileView } = await import("./file-view.tsx");
  const { queryClient } = await import("./query.ts");
  let commits = 0;
  const host = { id: "selected", name: "Test machine" };
  function File() {
    return (
      <Profiler
        id="file"
        onRender={() => {
          commits++;
        }}
      >
        <FileView host={host} path="sample.txt" />
      </Profiler>
    );
  }
  const slot = renderSlot(
    { component: File },
    {},
    {
      rpc: {
        readFile: () => ({ content: "before", sha256: "initial", headContent: "before" }),
        saveFile: () => ({ outcome: "written", sha256: "next", renderHint: false }),
      },
    },
  );
  try {
    const editor = EditorView.findFromDOM(
      await slot.findByRole("textbox", { name: "Edit sample.txt" }),
    );
    assert.ok(editor);
    await act(async () => editor.dispatch({ changes: { from: 0, to: 6, insert: "after" } }));
    commits = 0;
    await act(async () => editor.dispatch({ changes: { from: 5, insert: "!" } }));
    assert.equal(commits, 1);
    fireEvent.click(slot.getByText("Diff"));
    assert.match(slot.container.textContent ?? "", /\+after!/);
  } finally {
    slot.unmount();
    queryClient.clear();
  }
});
