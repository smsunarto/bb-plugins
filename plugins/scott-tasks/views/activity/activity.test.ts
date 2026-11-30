import { describe, expect, it } from "vitest";
import type { DisplayComment } from "../../shared/contract.js";
import { commentByline, formatFileSize, formatRelativeTime, splitSystemBody } from "./time.js";

const NOW = Date.parse("2026-07-15T12:00:00.000Z");
const at = (offsetMs: number) => new Date(NOW - offsetMs).toISOString();

describe("formatRelativeTime", () => {
  it("covers the just-now/minutes/hours/days ladder", () => {
    expect(formatRelativeTime(at(20_000), NOW)).toBe("just now");
    expect(formatRelativeTime(at(5 * 60_000), NOW)).toBe("5m ago");
    expect(formatRelativeTime(at(59 * 60_000), NOW)).toBe("59m ago");
    expect(formatRelativeTime(at(3 * 3_600_000), NOW)).toBe("3h ago");
    expect(formatRelativeTime(at(50 * 3_600_000), NOW)).toBe("2d ago");
  });

  it("clamps future timestamps (clock skew) to just now", () => {
    expect(formatRelativeTime(at(-90_000), NOW)).toBe("just now");
  });

  it("returns empty for an unparseable timestamp", () => {
    expect(formatRelativeTime("not-a-date", NOW)).toBe("");
  });
});

describe("splitSystemBody", () => {
  it("bolds the trailing author of a server system comment", () => {
    expect(splitSystemBody("Status changed to Done by You", "You")).toEqual([
      { text: "Status changed to Done by ", bold: false },
      { text: "You", bold: true },
    ]);
  });

  it("leaves bodies without the by-author suffix untouched", () => {
    expect(splitSystemBody("Task attached to thread", "You")).toEqual([
      { text: "Task attached to thread", bold: false },
    ]);
  });

  it("does not bold when the author only appears mid-sentence", () => {
    expect(splitSystemBody("You changed the status", "You")).toEqual([
      { text: "You changed the status", bold: false },
    ]);
  });

  it("shows stored ISO dates and CLI author names as the UI reads them", () => {
    const [prefix, author] = splitSystemBody("Due date changed to 2026-11-28 by cli", "cli");
    expect(prefix?.text).not.toContain("2026-11-28");
    expect(prefix?.text).toContain("Nov");
    expect(author).toEqual({ text: "Command line", bold: true });
    expect(splitSystemBody("Thread 2026-11-28 retro attached by You", "You")[0]?.text).toBe(
      "Thread 2026-11-28 retro attached by ",
    );
    expect(splitSystemBody("Due date changed to 2026-13-45 by You", "You")[0]?.text).toBe(
      "Due date changed to 2026-13-45 by ",
    );
    expect(splitSystemBody("Status changed to Done by agent (thr_1)", "agent (thr_1)")[1]).toEqual({
      text: "Agent",
      bold: true,
    });
  });
});

describe("commentByline", () => {
  const agentSource = {
    kind: "agent",
    threadId: "thr_worker",
    threadTitle: "Fix the login bug",
    provider: {
      id: "codex",
      name: "Codex",
      logoUrl: null,
      icon: null,
      strings: { iconTint: null },
    },
  } satisfies DisplayComment["source"];
  const base: DisplayComment = {
    id: "01HZZZZZZZZZZZZZZZZZZZZZC1",
    taskId: "01HZZZZZZZZZZZZZZZZZZZZZT1",
    source: agentSource,
    authorName: "agent (thr_worker)",
    body: "Done",
    notifiedCount: 0,
    createdAt: "2026-07-15T00:00:00.000Z",
    attachments: [],
  };

  it("links an agent comment to its thread by the resolved human title", () => {
    expect(commentByline(base)).toEqual({
      kind: "thread-link",
      threadId: "thr_worker",
      title: "Fix the login bug",
    });
  });

  it("falls back to the author name when the thread title is unresolved", () => {
    expect(commentByline({ ...base, source: { ...agentSource, threadTitle: null } })).toEqual({
      kind: "text",
      name: "Agent",
    });
  });

  it("names user comments by their author", () => {
    expect(commentByline({ ...base, source: { kind: "user" }, authorName: "You" })).toEqual({
      kind: "text",
      name: "You",
    });
  });
});

describe("formatFileSize", () => {
  it("scales bytes to KB and MB", () => {
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(204 * 1024)).toBe("204 KB");
    expect(formatFileSize(2.5 * 1024 * 1024)).toBe("2.5 MB");
  });
});
