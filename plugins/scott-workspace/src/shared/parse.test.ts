// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/parse.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Model } from "./model";
import { highlight, parseDateOnly, parseLen, parseQuick } from "./parse";
import { DEFAULT_TAGS, type Session, type Snapshot } from "./types";

// Friday, October 9, 2026, 2:36 PM local time: the moment the mockup screenshots show.
const NOW = new Date(2026, 9, 9, 14, 36);

beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterAll(() => {
  vi.useRealTimers();
});

const session = (
  id: string,
  day: string,
  start: number,
  end: number,
  title: string,
  tag?: string,
): Session => ({
  _id: id,
  _creationTime: 0,
  day,
  start,
  end,
  title,
  tag,
});

function model(sessions: Session[] = []): Model {
  const snap: Snapshot = {
    tasks: [],
    sessions,
    tags: DEFAULT_TAGS.map((t, i) => ({ ...t, _id: `tag${i}`, _creationTime: 0 })),
    nextNum: 27,
  };
  return new Model(snap);
}

const m = model([
  session("past", "2026-10-08", 540, 720, "Redesign session", "website"),
  session("now", "2026-10-09", 810, 930, "Redesign session", "website"),
  session("brand", "2026-10-06", 780, 900, "Brand session", "brand"),
]);

describe("parseQuick", () => {
  it('parses the mockup example "pricing hero fri 2pm 1h #website p2 due mon"', () => {
    const p = parseQuick("pricing hero fri 2pm 1h #website p2 due mon", m);
    expect(p.title).toBe("pricing hero");
    expect(p.tags).toEqual(["website"]);
    expect(p.priority).toBe(2);
    expect(p.length).toBe(60);
    expect(p.time).toBe(14 * 60);
    // Today is Friday and 2pm has passed, so "fri" means next Friday.
    expect(p.day).toBe("2026-10-16");
    expect(p.due).toBe("2026-10-12");
    expect(p.marks.map((x) => x.str)).toEqual(["#website", "p2", "due mon", "2pm", "1h", "fri"]);
  });

  it("keeps a weekday that is today when the time is still ahead", () => {
    const p = parseQuick("ship it fri 4pm", m);
    expect(p.day).toBe("2026-10-09");
    expect(p.time).toBe(16 * 60);
  });

  it("rolls a weekday that is today to next week once its time has passed", () => {
    expect(parseQuick("standup fri 9am", m).day).toBe("2026-10-16");
    expect(parseQuick("standup friday 2:30pm", m).day).toBe("2026-10-16");
  });

  it('reads "1-3pm" as 1 to 3 pm', () => {
    const p = parseQuick("design review 1-3pm", m);
    expect(p.title).toBe("design review");
    expect(p.time).toBe(13 * 60);
    expect(p.length).toBe(120);
    // No day given and 1pm has passed today, so it goes to tomorrow.
    expect(p.day).toBe("2026-10-10");
  });

  it('reads "11-1pm" as 11 am to 1 pm', () => {
    const p = parseQuick("sync 11-1pm tomorrow", m);
    expect(p.time).toBe(11 * 60);
    expect(p.length).toBe(120);
    expect(p.day).toBe("2026-10-10");
  });

  it('reads "noon"', () => {
    const p = parseQuick("lunch with design noon", m);
    expect(p.title).toBe("lunch with design");
    expect(p.time).toBe(720);
    expect(p.day).toBe("2026-10-10");
  });

  it('reads "next mon" as Monday of next week', () => {
    const p = parseQuick("kickoff next mon", m);
    expect(p.title).toBe("kickoff");
    expect(p.day).toBe("2026-10-12");
    expect(p.time).toBeNull();
  });

  it('reads "oct 20"', () => {
    const p = parseQuick("launch recap oct 20 10am", m);
    expect(p.day).toBe("2026-10-20");
    expect(p.time).toBe(600);
    expect(p.title).toBe("launch recap");
  });

  it('tags into the upcoming session with "@redesign"', () => {
    const p = parseQuick("polish pricing @redesign", m);
    expect(p.sessionId).toBe("now");
    expect(p.title).toBe("polish pricing");
  });

  it("falls back to the most recent past session when none is upcoming", () => {
    expect(parseQuick("fix tokens @brand", m).sessionId).toBe("brand");
    expect(parseQuick("fix tokens @nothing", m).sessionId).toBeNull();
  });

  it("keeps a pasted URL in the title and also makes it the link", () => {
    const p = parseQuick("review https://www.figma.com/design/pricing-v3 frames", m);
    expect(p.link).toBe("https://www.figma.com/design/pricing-v3");
    expect(p.title).toBe("review https://www.figma.com/design/pricing-v3 frames");
    expect(parseQuick("https://x.com/InesVale/status/1", m).title).toBe(
      "https://x.com/InesVale/status/1",
    );
  });

  it("reads lengths, priorities, 24-hour times and deadlines", () => {
    expect(parseQuick("a 1h 30m", m).length).toBe(90);
    expect(parseQuick("a 45m", m).length).toBe(45);
    expect(parseQuick("a 1.5h", m).length).toBe(90);
    expect(parseQuick("a !high", m).priority).toBe(2);
    expect(parseQuick("a p1", m).priority).toBe(1);
    expect(parseQuick("a 16:45", m).time).toBe(16 * 60 + 45);
    expect(parseQuick("a by fri", m).due).toBe("2026-10-09");
    expect(parseQuick("a due next week", m).due).toBe("2026-10-12");
  });

  it("leaves unknown tags and plain words in the title", () => {
    const p = parseQuick("Write #nope notes for the team", m);
    expect(p.tags).toEqual([]);
    expect(p.title).toBe("Write #nope notes for the team");
  });

  it("highlights each parsed word in its property color", () => {
    const text = "Reply to launch copy feedback tomorrow 4pm 30m #social";
    const p = parseQuick(text, m);
    expect(p.day).toBe("2026-10-10");
    expect(p.time).toBe(16 * 60);
    expect(p.length).toBe(30);
    const segs = highlight(text, p.marks);
    expect(segs.map((s) => s.text).join("")).toBe(text);
    expect(segs.filter((s) => s.c).map((s) => s.text)).toEqual([
      "tomorrow",
      "4pm",
      "30m",
      "#social",
    ]);
    expect(segs.find((s) => s.text === "#social")?.c).toContain("in oklab");
  });
});

describe("picker parsers", () => {
  it("parses lengths", () => {
    expect(parseLen("45m")).toBe(45);
    expect(parseLen("2h")).toBe(120);
    expect(parseLen("90")).toBe(90);
    expect(parseLen("0")).toBeNull();
    expect(parseLen("soon")).toBeNull();
  });

  it("parses dates", () => {
    expect(parseDateOnly("oct 20")).toBe("2026-10-20");
    expect(parseDateOnly("next mon")).toBe("2026-10-12");
    expect(parseDateOnly("tomorrow")).toBe("2026-10-10");
    expect(parseDateOnly("blah")).toBeNull();
  });
});
