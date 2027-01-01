import { describe, expect, it } from "vite-plus/test";
import type { Action } from "../../../core/language/types";
import { actionIntent } from "./action-logic";

const send = (text: string): Action => ({ kind: "action", type: "send", text });
const open = (url: string): Action => ({ kind: "action", type: "openUrl", url });
const copy = (text: string): Action => ({ kind: "action", type: "copy", text });

describe("actionIntent", () => {
  it("names each action that leaves the block with its glyph and what it carries", () => {
    expect(actionIntent([send("Open a PR for this branch")], { send: "stage" })).toEqual({
      glyph: "Sent",
      hint: "Add “Open a PR for this branch” to your message",
    });
    expect(actionIntent([open("https://example.com/docs")])).toEqual({
      glyph: "ExternalLink",
      hint: "Open https://example.com/docs",
    });
    expect(actionIntent([copy("fix/upload-race")])).toEqual({
      glyph: "Copy",
      hint: "Copy “fix/upload-race”",
    });
  });

  it("keeps a text of 200 characters whole, and cuts at 201", () => {
    expect(actionIntent([copy("a".repeat(200))]).hint).toBe(`Copy “${"a".repeat(200)}”`);
    expect(actionIntent([copy("a".repeat(201))]).hint).toBe(`Copy “${"a".repeat(200)}…”`);
  });
});
