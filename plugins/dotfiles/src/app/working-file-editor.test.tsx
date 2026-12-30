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

test("source edits emit the current document and save on blur", async () => {
  const onChange = vi.fn<(value: string) => void>();
  const onSave = vi.fn<() => void>();
  const slot = renderSlot(
    { component: WorkingFileEditor },
    {
      path: "unknown.txt",
      value: "original\n",
      onChange,
      onSave,
    },
  );
  const textbox = await slot.findByRole("textbox", { name: "Edit unknown.txt" });
  assert.equal(textbox.textContent, "original");
  assert.equal(onChange.mock.calls.length, 0);
  const editor = EditorView.findFromDOM(textbox);
  assert.ok(editor);
  await act(async () => {
    editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: "changed\n" } });
  });
  assert.deepEqual(onChange.mock.calls, [["changed\n"]]);
  fireEvent.blur(textbox);
  assert.equal(onSave.mock.calls.length, 1);
  slot.unmount();
});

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

for (const ending of ["\n", "\r\n"]) {
  test(
    "reloading a changed line separator preserves the next Enter " + JSON.stringify(ending),
    async () => {
      const changes: string[] = [];
      const replacement = "new" + ending + "copy";
      function Owner() {
        const [value, setValue] = useState(ending === "\n" ? "old\r\ncopy" : "old\ncopy");
        return (
          <>
            <button type="button" onClick={() => setValue(replacement)}>
              Reload
            </button>
            <WorkingFileEditor
              path="a.txt"
              value={value}
              onChange={(next) => changes.push(next)}
              onSave={() => {}}
            />
          </>
        );
      }
      const slot = renderSlot({ component: Owner }, {});
      try {
        const textbox = await slot.findByRole("textbox", { name: "Edit a.txt" });
        const editor = EditorView.findFromDOM(textbox);
        assert.ok(editor);
        fireEvent.click(slot.getByText("Reload"));
        assert.equal(editor.state.doc.lines, 2);
        assert.equal(editor.state.sliceDoc(), replacement);
        fireEvent.keyDown(editor.contentDOM, { key: "Enter", code: "Enter" });
        assert.deepEqual(changes, [ending + replacement]);
      } finally {
        slot.unmount();
      }
    },
  );
}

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

test("opening another source editor reuses the mounted syntax rules", () => {
  function visit(path: string) {
    const slot = renderSlot(
      { component: WorkingFileEditor },
      {
        path,
        value: "sample",
        onChange: () => {},
        onSave: () => {},
      },
    );
    assert.equal(slot.container.querySelector(".cm-content")?.textContent, "sample");
    slot.unmount();
    return Array.from(document.styleSheets).reduce((sum, sheet) => sum + sheet.cssRules.length, 0);
  }
  const initial = visit("first.txt");
  assert.ok(initial > 0);
  assert.equal(visit("second.txt"), initial);
});
