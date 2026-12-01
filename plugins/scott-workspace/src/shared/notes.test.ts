// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/notes.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { describe, expect, it } from "vitest";
import { notesDocument, notesText, parseDocument, storedNotes } from "./documentContent";

const doc = (...content: unknown[]) => JSON.stringify({ type: "doc", content });
const p = (text?: string) =>
  text ? { type: "paragraph", content: [{ type: "text", text }] } : { type: "paragraph" };

describe("task descriptions", () => {
  it("turns a plain description into one paragraph per line", () => {
    expect(notesDocument("a\n\nb")).toEqual({ type: "doc", content: [p("a"), p(), p("b")] });
  });

  it("reads rich descriptions and their plain text", () => {
    const rich = doc(
      p("Intro"),
      {
        type: "bulletList",
        content: [
          { type: "listItem", content: [p("one")] },
          { type: "listItem", content: [p("two")] },
        ],
      },
      { type: "image", attrs: { src: "https://x.convex.cloud/api/storage/1" } },
    );
    expect(notesDocument(rich)).toEqual(JSON.parse(rich));
    expect(notesText(rich)).toBe("Intro\n• one\n• two\n[image]");
    expect(notesText("plain {text}")).toBe("plain {text}");
  });

  it("reads tables as their rows, and refuses a malformed one", () => {
    const cell = (type: string, text: string) => ({
      type,
      attrs: { colspan: 1, rowspan: 1, colwidth: null },
      content: [p(text)],
    });
    const table = doc({
      type: "table",
      content: [
        {
          type: "tableRow",
          content: [cell("tableHeader", "Channel"), cell("tableHeader", "Date")],
        },
        { type: "tableRow", content: [cell("tableCell", "X"), cell("tableCell", "Nov 12")] },
      ],
    });
    expect(parseDocument(table)).toEqual(JSON.parse(table));
    expect(notesText(table)).toBe("Channel | Date\nX | Nov 12");
    expect(() => parseDocument(doc({ type: "table", content: [p("loose")] }))).toThrow(
      "Invalid document content",
    );
    expect(() =>
      parseDocument(
        doc({
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [{ type: "tableCell", attrs: { colspan: 0 }, content: [p("x")] }],
            },
          ],
        }),
      ),
    ).toThrow("Invalid document content");
  });

  it("stores an empty editor as an empty description", () => {
    expect(storedNotes({ type: "doc", content: [p()] })).toBe("");
    expect(storedNotes({ type: "doc", content: [p("x")] })).toBe(doc(p("x")));
  });

  it("only accepts https images", () => {
    expect(() =>
      parseDocument(doc({ type: "image", attrs: { src: "javascript:alert(1)" } })),
    ).toThrow();
    expect(() =>
      parseDocument(doc({ type: "image", attrs: { src: "https://a/b.png" } })),
    ).not.toThrow();
  });
});
