import { afterEach, describe, expect, it } from "vite-plus/test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import type { Editor } from "@tiptap/core";
import { MarkdownEditor, type MarkdownEditorProps } from "./editor";
import { sourceModeReason } from "./engine";

afterEach(cleanup);

function Controlled(
  props: Omit<MarkdownEditorProps, "onChange"> & { onChange?(text: string): void },
) {
  const [value, setValue] = useState(props.value);
  return (
    <MarkdownEditor
      {...props}
      value={value}
      onChange={(text) => {
        setValue(text);
        props.onChange?.(text);
      }}
    />
  );
}

it("preserves CRLF and suggestion fences in source mode without an initial change", () => {
  const original = "```suggestion\r\nreplacement\r\n```\r\n";
  const changes: string[] = [];
  render(
    <Controlled aria-label="Summary" value={original} onChange={(text) => changes.push(text)} />,
  );
  expect(screen.getByRole("radio", { name: "Rich text" })).toHaveProperty("disabled", true);
  expect(changes).toEqual([]);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "```suggestion\nnew\n```\n" } });
  expect(changes).toEqual(["```suggestion\r\nnew\r\n```\r\n"]);
});

it("keeps read-only source content and forwards submission shortcuts", () => {
  let submitted = 0;
  render(
    <MarkdownEditor
      aria-label="Review"
      id="review"
      aria-describedby="hint"
      value="saved"
      readOnly
      onChange={() => {
        throw new Error("read-only edit");
      }}
      onKeyDown={(event) => {
        if (event.ctrlKey && event.key === "Enter") submitted++;
      }}
    />,
  );
  fireEvent.click(screen.getByRole("radio", { name: "Markdown source" }));
  expect(screen.getByRole("textbox")).toHaveProperty("readOnly", true);
  fireEvent.keyDown(screen.getByRole("textbox"), { ctrlKey: true, key: "Enter" });
  expect(submitted).toBe(1);
});

describe("source fidelity gate", () => {
  const embedded = ["before\n\n<!-- hidden -->", "$$\nx\n$$", '::html{src="x"}', "Use <id> here."];
  for (const source of ["[ref]: https://example.com\n", ...embedded]) {
    it(`keeps syntax visible by default: ${source.slice(0, 15)}`, () =>
      expect(sourceModeReason(source)).not.toBeNull());
  }
});

describe("agent instruction syntax opens in rich text", () => {
  const AGENTS =
    [
      "# Rules",
      "<!-- gitbutler-agent-setup:start -->",
      "Name it `<kebab-name>` or <kebab-name>.",
      "<DIGEST IF FILE PATH UNAVAILABLE>",
      ":::note\nBe careful here.\n:::",
      "<!-- gitbutler-agent-setup:end -->",
    ].join("\n\n") + "\n";

  it("keeps every raw block byte-exact when a heading is edited", () => {
    let editor: Editor | null = null;
    const changes: string[] = [];
    render(
      <Controlled
        aria-label="Instructions"
        value={AGENTS}
        onChange={(text) => changes.push(text)}
        onEditor={(value) => {
          editor = value;
        }}
      />,
    );
    act(() => {
      editor!.commands.insertContentAt(1, "Agent ");
    });
    expect(changes.at(-1)).toBe(AGENTS.replace("# Rules", "# Agent Rules"));
  });
});
