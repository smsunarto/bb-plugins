// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ATTACHMENT_EXPIRY_MS,
  MAX_PROMPT_STASHES,
  PROMPT_STASH_STORAGE_KEY,
  deletePromptStash,
  formatStashTimestamp,
  hasExpiredAttachments,
  readPromptStashes,
  resetPromptStashCacheForTest,
  savePromptStash,
  stashContextTag,
  stashPreviewText,
} from "./store";

afterEach(() => {
  localStorage.clear();
  resetPromptStashCacheForTest();
  vi.restoreAllMocks();
});

describe("prompt-stash store", () => {
  it("stores stashes newest first and preserves mentions, attachments, and context", () => {
    const first = savePromptStash({
      text: "First draft @file",
      mentions: [
        {
          kind: "path",
          from: 12,
          to: 17,
          label: "file",
          path: "src/index.ts",
          source: "workspace",
          entryKind: "file",
        },
      ],
      attachments: [
        {
          type: "localImage",
          path: "/uploads/a.png",
          name: "a.png",
          mimeType: "image/png",
          sizeBytes: 1234,
          sourceProjectId: "proj_1",
        },
      ],
      context: {
        scopeKind: "thread",
        threadId: "thr_1",
        projectId: "proj_1",
        projectName: "bb-plugins",
        environmentLabel: "dev-pc",
        providerId: "claude",
        model: "claude-opus-4-6",
      },
      createdAt: 1_000,
    });
    expect(first.ok).toBe(true);

    const second = savePromptStash({
      text: "Second draft",
      mentions: [],
      attachments: [],
      context: { scopeKind: "new-thread" },
      createdAt: 2_000,
    });
    expect(second.ok).toBe(true);

    const list = readPromptStashes();
    expect(list).toHaveLength(2);
    expect(list[0]!.text).toBe("Second draft");
    expect(list[1]!.text).toBe("First draft @file");
    expect(list[1]!.mentions).toHaveLength(1);
    expect(list[1]!.attachments).toHaveLength(1);
    expect(list[1]!.context.projectName).toBe("bb-plugins");
    expect(list[1]!.context.environmentLabel).toBe("dev-pc");
  });

  it("caps stored stashes at 100 entries keeping newest first", () => {
    for (let index = 0; index < MAX_PROMPT_STASHES + 15; index += 1) {
      const result = savePromptStash({
        text: `Draft #${index}`,
        mentions: [],
        attachments: [],
        context: { scopeKind: "new-thread" },
        createdAt: index * 1000,
      });
      expect(result.ok).toBe(true);
    }

    const list = readPromptStashes();
    expect(list).toHaveLength(MAX_PROMPT_STASHES);
    expect(list[0]!.text).toBe(`Draft #${MAX_PROMPT_STASHES + 14}`);
    expect(list[MAX_PROMPT_STASHES - 1]!.text).toBe("Draft #15");
  });

  it("never auto-deletes old stashes and flags 24h upload expiry for old attachments", () => {
    const oldTimestamp = Date.now() - ATTACHMENT_EXPIRY_MS - 60_000;
    const saved = savePromptStash({
      text: "Old draft with screenshot",
      mentions: [],
      attachments: [{ type: "localImage", path: "/uploads/old.png", name: "old.png" }],
      context: { scopeKind: "thread", projectName: "bb" },
      createdAt: oldTimestamp,
    });
    expect(saved.ok).toBe(true);

    resetPromptStashCacheForTest();
    const loaded = readPromptStashes();
    expect(loaded).toHaveLength(1);
    expect(hasExpiredAttachments(loaded[0]!)).toBe(true);

    const freshNoAttach = savePromptStash({
      text: "Old text only",
      mentions: [],
      attachments: [],
      context: { scopeKind: "new-thread" },
      createdAt: oldTimestamp,
    });
    expect(freshNoAttach.ok).toBe(true);
    if (freshNoAttach.ok) {
      expect(hasExpiredAttachments(freshNoAttach.entry)).toBe(false);
    }
  });

  it("deletes a specific stash by id without affecting others", () => {
    const a = savePromptStash({
      text: "Keep me",
      mentions: [],
      attachments: [],
      context: { scopeKind: "new-thread" },
    });
    const b = savePromptStash({
      text: "Delete me",
      mentions: [],
      attachments: [],
      context: { scopeKind: "new-thread" },
    });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;

    const deleted = deletePromptStash(b.entry.id);
    expect(deleted?.id).toBe(b.entry.id);
    expect(readPromptStashes().map((entry) => entry.id)).toEqual([a.entry.id]);
  });

  it("handles corrupted localStorage JSON gracefully and reports storage quota errors", () => {
    localStorage.setItem(PROMPT_STASH_STORAGE_KEY, "{not-valid-json");
    resetPromptStashCacheForTest();
    expect(readPromptStashes()).toEqual([]);

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    const result = savePromptStash({
      text: "Cannot persist",
      mentions: [],
      attachments: [],
      context: { scopeKind: "new-thread" },
    });
    expect(result.ok).toBe(false);
  });

  it("formats preview snippets, context tags, and relative timestamps", () => {
    const now = 10_000_000;
    expect(formatStashTimestamp(now - 10_000, now)).toBe("Just now");
    expect(formatStashTimestamp(now - 5 * 60_000, now)).toBe("5m ago");
    expect(formatStashTimestamp(now - 3 * 3_600_000, now)).toBe("3h ago");
    expect(formatStashTimestamp(now - 2 * 86_400_000, now)).toBe("2d ago");

    expect(
      stashContextTag({
        scopeKind: "thread",
        projectName: "bb-plugins",
        environmentLabel: "dev-pc",
      }),
    ).toBe("bb-plugins · dev-pc");

    expect(
      stashPreviewText({
        id: "1",
        createdAt: now,
        text: "   ",
        mentions: [],
        attachments: [{ type: "localFile", path: "/a", name: "a.txt" }],
        context: { scopeKind: "new-thread" },
      }),
    ).toBe("(1 attachment)");
  });
});
