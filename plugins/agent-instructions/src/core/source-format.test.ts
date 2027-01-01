import { describe, expect, test } from "vite-plus/test";
import { parseDocFile, serializeDocFile } from "./source-format.ts";

describe("doc format", () => {
  test("prevents YAML frontmatter injection when plain doc body begins with --- block", () => {
    const spoofedBody = "---\nname: Spoofed\nenabled: false\n---\n\nBody\n";
    const serialized = serializeDocFile({
      id: "notes",
      name: "notes",
      enabled: true,
      body: spoofedBody,
      hasFrontmatter: false,
    });
    const parsed = parseDocFile("notes", serialized);
    expect(parsed.name).toBe("notes");
    expect(parsed.enabled).toBe(true);
    expect(parsed.body).toBe(spoofedBody);
  });
});
