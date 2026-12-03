import { describe, expect, test } from "bun:test";

import { UI_FONT_STACKS } from "../plugins/monokai/shared/ui-font.ts";
import { SF_PRO_FACES, judge, missingFaces, parseArgs, type Probe } from "./ui-font.ts";

const sfPro = UI_FONT_STACKS["SF Pro"];
const probe = (overrides: Partial<Probe>): Probe => ({
  font: "SF Pro",
  stack: sfPro,
  nodes: 3,
  faces: [],
  ...overrides,
});
const face = (family: string, glyphs: number, postScriptName = family, weight = "400") => ({
  family,
  postScriptName,
  custom: false,
  glyphs,
  weight,
});

describe("ui-font install", () => {
  test("names every SF Pro Text and Display face the way fontconfig lists them", () => {
    expect(SF_PRO_FACES).toHaveLength(36);
    expect(SF_PRO_FACES).toContainEqual({
      file: "SF-Pro-Text-Medium.otf",
      family: "SF Pro Text",
      style: "Medium",
    });
    expect(SF_PRO_FACES).toContainEqual({
      file: "SF-Pro-Display-BoldItalic.otf",
      family: "SF Pro Display",
      style: "Bold Italic",
    });
  });

  test("reports only the faces fc-list lacks", () => {
    const listed = SF_PRO_FACES.filter((f) => f.style !== "Medium")
      .map((f) => `${f.family}|${f.style}`)
      .join("\n");
    expect(missingFaces(listed).map((f) => f.file)).toEqual([
      "SF-Pro-Text-Medium.otf",
      "SF-Pro-Display-Medium.otf",
    ]);
    expect(missingFaces("")).toHaveLength(36);
  });

  test("reads fc-list lines that hold several names", () => {
    const one = [SF_PRO_FACES[0]!];
    expect(
      missingFaces(`SF Pro Text,SF Pro Text Ultralight|Regular,${one[0]!.style}`, one),
    ).toEqual([]);
  });
});

describe("ui-font check", () => {
  test("passes when the UI text drew in SF Pro", () => {
    const verdict = judge(
      probe({ faces: [face("SF Pro Text", 980, "SFProText-Regular"), face("SF Pro Text", 20)] }),
    );
    expect(verdict.ok).toBe(true);
    expect(verdict.lines[0]).toContain("100.0% SF Pro");
  });

  test("accepts the name macOS reports for its system font", () => {
    expect(judge(probe({ faces: [face(".SF NS", 500)] })).ok).toBe(true);
  });

  test("fails a page whose stack is still Inter, before measuring anything", () => {
    const verdict = judge(probe({ stack: UI_FONT_STACKS["Inter (Default)"] }));
    expect(verdict.ok).toBe(false);
    expect(verdict.lines[0]).toContain("not SF Pro's");
  });

  test("fails and names the fallback when SF Pro is missing on the host", () => {
    const verdict = judge(probe({ faces: [face("Liberation Sans", 1500)] }));
    expect(verdict.ok).toBe(false);
    expect(verdict.lines.join("\n")).toContain("drew in Liberation Sans instead of SF Pro");
  });

  test("fails when a fallback draws more than 5% of the glyphs", () => {
    expect(judge(probe({ faces: [face("SF Pro Text", 90), face("DejaVu Sans", 10)] })).ok).toBe(
      false,
    );
    expect(judge(probe({ faces: [face("SF Pro Text", 99), face("Noto Color Emoji", 1)] })).ok).toBe(
      true,
    );
  });

  test("fails a page with no UI text rather than passing it", () => {
    expect(judge(probe({ nodes: 0 })).ok).toBe(false);
  });

  test("checks for Inter when asked to", () => {
    const inter = probe({ font: "Inter (Default)", stack: UI_FONT_STACKS["Inter (Default)"] });
    expect(judge({ ...inter, faces: [face("Inter", 400)] }).ok).toBe(true);
    expect(judge({ ...inter, faces: [face("SF Pro Text", 400)] }).ok).toBe(false);
  });

  test("parses the commands", () => {
    expect(parseArgs(["check", "--session", "s", "--font", "Inter (Default)"])).toMatchObject({
      command: "check",
      session: "s",
      font: "Inter (Default)",
    });
    expect(parseArgs(["apply", "--name", "review"]).name).toBe("review");
    expect(() => parseArgs(["check"])).toThrow("check needs --session");
    expect(() => parseArgs(["check", "--session", "s", "--font", "Helvetica"])).toThrow(
      "--font must be one of",
    );
  });
});
