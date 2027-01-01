// @vitest-environment jsdom
import { migrateTemplates, PROMPT_STASH_STORAGE_KEY } from "../app/templates/migrate";
import Database from "better-sqlite3";
import { expect, it } from "vite-plus/test";
import { templateLibrary } from "./templates";
import { imports } from "../contract/templates";
import { hasExpiredAttachments } from "../core/templates";

it("retries an interrupted migration without loss, duplicates or resurrection", async () => {
  const lib = templateLibrary(new Database(":memory:"));
  const raw = JSON.stringify(
    Array.from({ length: 101 }, (_, i) => ({
      id: String(i),
      text: "Title\n@path",
      createdAt: 1,
      mentions: [{ kind: "path", from: 6, to: 11, label: "path" }],
      attachments: [{ type: "localFile", path: "a", name: "a" }],
    })),
  );
  localStorage.setItem(PROMPT_STASH_STORAGE_KEY, raw);
  await expect(
    migrateTemplates(async (entries) => {
      expect(entries[0]?.context.projectId).toBeNull();
      lib.changeTemplates({ type: "add", entries });
      throw Error("offline");
    }),
  ).rejects.toThrow("offline");
  expect(localStorage.getItem(PROMPT_STASH_STORAGE_KEY)).toBe(raw);
  expect(lib.templates()).toHaveLength(101);
  const first = lib.templates()[0]!;
  expect(first.title).toBe("Title");
  expect(hasExpiredAttachments(first)).toBe(true);
  lib.changeTemplates({
    type: "edit",
    id: first.id,
    revision: 0,
    text: "New Title\n@path",
    title: "New",
  });
  expect(lib.templates()[0]?.mentions[0]?.from).toBe(10);
  expect(() => lib.changeTemplates({ type: "delete", id: first.id, revision: 0 })).toThrow();
  lib.changeTemplates({ type: "delete", id: first.id, revision: 1 });
  await migrateTemplates(async (entries) => lib.changeTemplates({ type: "add", entries }));
  expect(localStorage.getItem(PROMPT_STASH_STORAGE_KEY)).toBeNull();
  expect(lib.templates()).toHaveLength(100);
});
it("validates imports and deduplicates retries", () => {
  const lib = templateLibrary(new Database(":memory:"));
  const input = [{ title: "Game", text: "Test" }];
  expect(imports.safeParse([...input, { title: "", text: "" }]).success).toBe(false);
  expect(lib.importTemplates(input)).toBe(1);
  expect(lib.importTemplates(input)).toBe(0);
  expect(lib.templates()).toHaveLength(1);
});
