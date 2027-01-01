import { describe, expect, it } from "vite-plus/test";
import type { ComposerDraftSnapshot, ComposerMention } from "@get-bb/plugin-sdk/app";
import {
  completedKeywords,
  findKeywords,
  followEdit,
  standsAt,
  keywordSelection,
  spliceTyped,
  withoutRanges,
  type KeywordSources,
} from "./setting-keywords";

const sources: KeywordSources = {
  reasoningLevels: new Set(["low", "high", "xhigh"]),
  starredModels: [
    { providerId: "claude-code", model: "claude-opus-5-5", label: "Opus 5.5" },
    { providerId: "codex", model: "gpt-6.1-sol" },
    { providerId: "codex", model: "gpt-6-astra", label: "GPT-6-Astra" },
  ],
};

const draft = (text: string, mentions: ComposerMention[] = []): ComposerDraftSnapshot => ({
  text,
  mentions,
  attachments: [],
});

describe("keywordSelection", () => {
  it("reads permission modes, reasoning levels and starred models", () => {
    expect(keywordSelection("full", sources)).toEqual({ selection: { permissionMode: "full" } });
    expect(keywordSelection("approve", sources)).toEqual({ selection: { permissionMode: "auto" } });
    expect(keywordSelection("XHigh", sources)).toEqual({ selection: { reasoningLevel: "xhigh" } });
    expect(keywordSelection("opus", sources)).toEqual({
      selection: { providerId: "claude-code", model: "claude-opus-5-5" },
    });
    expect(keywordSelection("sol", sources)).toEqual({
      selection: { providerId: "codex", model: "gpt-6.1-sol" },
    });
  });

  it("names no setting for other words and numbers, and refuses an ambiguous model", () => {
    expect(keywordSelection("foo", sources)).toBeNull();
    expect(keywordSelection("5", sources)).toBeNull();
    expect(keywordSelection("constructor", sources)).toBeNull();
    expect(keywordSelection("gpt", sources)).toEqual({
      error: "#gpt matches more than one starred model: gpt-6.1-sol, GPT-6-Astra.",
    });
  });
});

describe("keywordSelection with a starred model inside another's id", () => {
  const opus = { providerId: "claude-code", model: "claude-opus-5-5" };
  const fable = { providerId: "claude-code", model: "claude-fable-5-2" };
  const stars = {
    reasoningLevels: new Set<string>(),
    starredModels: [
      { providerId: "codex", model: "gpt-6.1-sol" },
      { providerId: "codex", model: "gpt-6-astra" },
      opus,
      fable,
      { providerId: "devin", model: "fusion-claude-fable-5-2-medium-sidekick-swe-2-flash-max" },
      { providerId: "devin", model: "fusion-claude-opus-5-5-medium-sidekick-swe-2-flash-max" },
    ],
  } satisfies KeywordSources;
  const labelled: KeywordSources = {
    ...stars,
    starredModels: stars.starredModels.map((entry) => ({
      ...entry,
      label: entry.model.replaceAll("-", " "),
    })),
  };

  it.each([
    ["without display names", stars],
    ["with display names", labelled],
  ])("picks the model the other matches are built on, %s", (_name, sources) => {
    expect(keywordSelection("opus", sources)).toEqual({ selection: opus });
    expect(keywordSelection("fable", sources)).toEqual({ selection: fable });
    expect(keywordSelection("claude-opus-5-5", sources)).toEqual({ selection: opus });
  });

  it("still refuses models that are not built on one another", () => {
    expect(keywordSelection("gpt", stars)).toHaveProperty("error");
    expect(keywordSelection("fusion", stars)).toHaveProperty("error");
    expect(keywordSelection("claude", stars)).toHaveProperty("error");
  });

  it("refuses a shorter id that is not a run of words in the longer one", () => {
    const sources: KeywordSources = {
      reasoningLevels: new Set(),
      starredModels: [
        { providerId: "codex", model: "gpt-6" },
        { providerId: "codex", model: "gpt-6.1-sol" },
        { providerId: "devin", model: "sol-with-gpt-inside-6" },
      ],
    };
    expect(keywordSelection("gpt", sources)).toHaveProperty("error");
  });
});

describe("keywordSelection with blends, versions and providers of one model", () => {
  const star = (providerId: string, model: string) => ({ providerId, model });
  const starred = (...models: ReturnType<typeof star>[]): KeywordSources => ({
    reasoningLevels: new Set(),
    starredModels: models,
  });
  const opus = star("claude-code", "claude-opus-5-6");
  const fable = star("claude-code", "claude-fable-5-2");
  const listed: KeywordSources = starred(
    star("devin", "fusion-claude-fable-5-2-medium-sidekick-swe-2-flash-max"),
    star("devin", "fusion-claude-opus-5-5-medium-sidekick-swe-2-flash-max"),
    star("antigravity", "gemini-4-neon"),
    star("antigravity", "gemini-4-carbon"),
    star("acp-antigravity", "gemini-4-neon"),
    star("codex", "gpt-6.3-astra"),
    star("nanocode", "gpt-6.3-astra"),
    fable,
    opus,
  );
  const labelled: KeywordSources = {
    ...listed,
    starredModels: listed.starredModels?.map((entry) => ({
      ...entry,
      label: entry.model.replaceAll("-", " "),
    })),
  };

  describe.each([
    ["before BB lists the models", listed],
    ["once BB lists the models", labelled],
  ])("%s", (_name, sources) => {
    it.each([
      ["opus", opus],
      ["claude-opus-5-6", opus],
      ["fable", fable],
      ["astra", star("codex", "gpt-6.3-astra")],
      ["neon", star("antigravity", "gemini-4-neon")],
      ["gemini-4-neon", star("antigravity", "gemini-4-neon")],
      ["carbon", star("antigravity", "gemini-4-carbon")],
    ])("#%s sets one model", (word, model) => {
      expect(keywordSelection(word, sources)).toEqual({ selection: model });
    });

    it.each(["gemini", "claude", "fusion"])("#%s sets none it cannot tell apart", (word) => {
      expect(keywordSelection(word, sources)).toHaveProperty("error");
    });
  });

  it("names each different model once in the error", () => {
    expect(keywordSelection("gemini", listed)).toEqual({
      error: "#gemini matches more than one starred model: gemini-4-neon, gemini-4-carbon.",
    });
    expect(keywordSelection("gemini", labelled)).toEqual({
      error: "#gemini matches more than one starred model: gemini 4 neon, gemini 4 carbon.",
    });
  });

  it.each([
    ["opus", "claude-opus-5-5", "claude-opus-5-6"],
    ["opus", "claude-opus-5-9", "claude-opus-5-10"],
    ["opus", "claude-opus-5-9", "claude-opus-6"],
    ["opus", "claude-opus-4-20250514", "claude-opus-4-5-20251101"],
    ["gpt", "gpt-5-2025-08-07", "gpt-5.2"],
    ["astra", "gpt-6.3-astra", "gpt-6.10-astra"],
    ["kimi", "kimi-k2.5", "kimi-k3"],
  ])("#%s sets the newest, %s being older than %s", (word, older, newer) => {
    const [old, latest] = [star("p", older), star("p", newer)];
    expect(keywordSelection(word, starred(old, latest))).toEqual({ selection: latest });
    expect(keywordSelection(word, starred(latest, old))).toEqual({ selection: latest });
    // Its full id still names the older one.
    expect(keywordSelection(older, starred(old, latest))).toEqual({ selection: old });
  });

  it("sets the model itself, however new the version a blend is built on", () => {
    const blend = star("devin", "fusion-claude-opus-5-7-medium");
    expect(keywordSelection("opus", starred(blend, opus))).toEqual({ selection: opus });
    expect(
      keywordSelection("opus", starred(star("claude-code", "claude-opus-5-6[1m]"), opus)),
    ).toEqual({ selection: opus });
  });
});

describe("findKeywords", () => {
  it("finds keywords followed by a space, not one still being typed", () => {
    expect(findKeywords(draft("#high fix #foo and #opus now #full"), sources)).toEqual([
      { word: "high", from: 0, to: 5 },
      { word: "opus", from: 19, to: 24 },
    ]);
  });

  it("skips a # inside a word or another mention", () => {
    const mention: ComposerMention = {
      kind: "thread",
      threadId: "t",
      label: "#low",
      from: 0,
      to: 4,
    };
    expect(findKeywords(draft("#low a#high ", [mention]), sources)).toEqual([]);
  });
});

describe("withoutRanges", () => {
  it("removes each keyword with one following space and shifts later mentions", () => {
    const thread: ComposerMention = {
      kind: "thread",
      threadId: "t1",
      label: "x",
      from: 14,
      to: 20,
    };
    expect(
      withoutRanges(draft("Fix #high the @t1abc bug", [thread]), [{ from: 4, to: 9 }]),
    ).toEqual({ text: "Fix the @t1abc bug", mentions: [{ ...thread, from: 8, to: 14 }] });
  });
});

describe("keywordSelection with projects and machines", () => {
  const web = { id: "proj_web", name: "alpha-web" };
  const api = { id: "proj_api", name: "alpha-api" };
  const bb = { id: "proj_bb", name: "bb" };
  const plugins = { id: "proj_plugins", name: "bb-plugins" };
  const highScores = { id: "proj_high", name: "high-scores" };
  const devPc = { id: "host_pc", name: "dev-pc", connected: true };
  const mac = { id: "host_mac", name: "Studio Mac", connected: false };
  const places: KeywordSources = {
    ...sources,
    projects: [web, api, bb, plugins, highScores],
    machines: [devPc, mac],
    placementEditable: true,
  };

  it("names a project by its exact name or id, or a word of its name, in any case", () => {
    expect(keywordSelection("alpha-web", places)).toEqual({
      selection: { projectId: "proj_web" },
      place: true,
    });
    expect(keywordSelection("Proj_API", places)).toEqual({
      selection: { projectId: "proj_api" },
      place: true,
    });
    expect(keywordSelection("WEB", places)).toEqual({
      selection: { projectId: "proj_web" },
      place: true,
    });
    expect(keywordSelection("scores", places)).toEqual({
      selection: { projectId: "proj_high" },
      place: true,
    });
  });

  it("lets an exact name win over word matches", () => {
    expect(keywordSelection("bb", places)).toEqual({
      selection: { projectId: "proj_bb" },
      place: true,
    });
    expect(keywordSelection("plugins", places)).toEqual({
      selection: { projectId: "proj_plugins" },
      place: true,
    });
  });

  it("refuses an ambiguous project and lists the candidates", () => {
    expect(keywordSelection("alpha", places)).toEqual({
      error: "#alpha matches more than one project: alpha-web, alpha-api.",
      place: true,
    });
  });

  it("names a connected machine and refuses an offline one", () => {
    expect(keywordSelection("dev-pc", places)).toEqual({ machine: devPc, place: true });
    expect(keywordSelection("pc", places)).toEqual({ machine: devPc, place: true });
    expect(keywordSelection("studio", places)).toEqual({
      error: "Studio Mac is offline.",
      place: true,
    });
  });

  it("refuses a word that names both a project and a machine", () => {
    const both: KeywordSources = {
      ...places,
      machines: [...(places.machines ?? []), { id: "host_web", name: "web-box", connected: true }],
    };
    expect(keywordSelection("web", both)).toEqual({
      error: "#web names both a project and a machine: alpha-web, web-box.",
      place: true,
    });
  });

  it("keeps permission modes, reasoning levels and starred models ahead of projects", () => {
    const shadowing: KeywordSources = {
      ...places,
      projects: [
        ...(places.projects ?? []),
        { id: "proj_full", name: "full-stack" },
        { id: "proj_opus", name: "opus-site" },
      ],
    };
    expect(keywordSelection("high", shadowing)).toEqual({ selection: { reasoningLevel: "high" } });
    expect(keywordSelection("full", shadowing)).toEqual({ selection: { permissionMode: "full" } });
    expect(keywordSelection("opus", shadowing)).toEqual({
      selection: { providerId: "claude-code", model: "claude-opus-5-5" },
    });
    expect(keywordSelection("gpt", shadowing)).toEqual({
      error: "#gpt matches more than one starred model: gpt-6.1-sol, GPT-6-Astra.",
    });
  });

  it("explains why a composer outside a new thread cannot change its project or machine", () => {
    const thread: KeywordSources = { ...places, placementEditable: false };
    expect(keywordSelection("web", thread)).toEqual({
      error: "Only a new thread can change its project.",
      place: true,
    });
    expect(keywordSelection("dev-pc", thread)).toEqual({
      error: "Only a new thread can change its machine.",
      place: true,
    });
  });

  it("leaves numbers and unknown words alone", () => {
    const numbered: KeywordSources = { ...places, projects: [{ id: "proj_5", name: "5" }] };
    expect(keywordSelection("5", numbered)).toBeNull();
    expect(keywordSelection("nothing", places)).toBeNull();
  });

  it("finds project and machine keywords in a draft", () => {
    expect(
      findKeywords(draft("ship it #web #dev-pc #5 #nothing now"), places).map((m) => m.word),
    ).toEqual(["web", "dev-pc"]);
  });

  it("caps the candidate list in an ambiguity error", () => {
    const many: KeywordSources = {
      ...places,
      projects: ["a", "b", "c", "d"].map((letter) => ({
        id: `proj_${letter}`,
        name: `shared-${letter}`,
      })),
    };
    expect(keywordSelection("shared", many)).toEqual({
      error: "#shared matches more than one project: shared-a, shared-b, shared-c, ….",
      place: true,
    });
  });
});

describe("keywordSelection with a machine's short form", () => {
  const personalMac = { id: "host_pmac", name: "Personal Mac", connected: true };
  const devMac = { id: "host_dmac", name: "Dev Mac", connected: true };
  const devPc = { id: "host_dpc", name: "Dev PC", connected: true };
  const loaded: KeywordSources = {
    ...sources,
    projects: [{ id: "proj_web", name: "alpha-web" }],
    machines: [personalMac, devMac, devPc],
    placementEditable: true,
  };
  const withMachines = (...names: string[]): KeywordSources => ({
    ...loaded,
    machines: names.map((name) => ({ id: `host_${name}`, name, connected: true })),
  });
  const machineNamed = (word: string, from: KeywordSources) => {
    const request = keywordSelection(word, from);
    return request && "machine" in request ? request.machine.name : request;
  };

  it.each([
    ["pmac", personalMac],
    ["dmac", devMac],
    ["dpc", devPc],
    ["DMac", devMac],
    ["DPC", devPc],
  ])("picks the machine #%s is short for", (word, machine) => {
    expect(keywordSelection(word, loaded)).toEqual({ machine, place: true });
  });

  it("refuses an offline machine, and any machine outside a new thread", () => {
    expect(
      keywordSelection("dmac", { ...loaded, machines: [{ ...devMac, connected: false }] }),
    ).toEqual({ error: "Dev Mac is offline.", place: true });
    expect(keywordSelection("dmac", { ...loaded, placementEditable: false })).toEqual({
      error: "Only a new thread can change its machine.",
      place: true,
    });
  });

  it("leaves the word as text until every list has loaded", () => {
    for (const list of ["reasoningLevels", "starredModels", "projects", "machines"] as const) {
      expect(keywordSelection("dmac", { ...loaded, [list]: undefined })).toBeNull();
    }
  });

  it("gives way to every other meaning of the word", () => {
    // Short forms `full`, `high`, `opus` and `web`, each already taken.
    const taken = withMachines("F Ull", "H Igh", "O Pus", "W Eb");
    expect(keywordSelection("full", taken)).toEqual({ selection: { permissionMode: "full" } });
    expect(keywordSelection("high", taken)).toEqual({ selection: { reasoningLevel: "high" } });
    expect(keywordSelection("opus", taken)).toEqual({
      selection: { providerId: "claude-code", model: "claude-opus-5-5" },
    });
    expect(keywordSelection("web", taken)).toEqual({
      selection: { projectId: "proj_web" },
      place: true,
    });
    expect(machineNamed("dmac", withMachines("Dev Mac", "dmac"))).toBe("dmac");
    expect(machineNamed("dmac", withMachines("Dev Mac", "Old dmac"))).toBe("Old dmac");
    // Whole words stay ambiguous as they were.
    expect(keywordSelection("mac", loaded)).toEqual({
      error: "#mac matches more than one machine: Personal Mac, Dev Mac.",
      place: true,
    });
  });

  it("refuses a short form two machines share", () => {
    expect(keywordSelection("dpc", withMachines("Dev PC", "Desk PC"))).toEqual({
      error: "#dpc matches more than one machine: Dev PC, Desk PC.",
      place: true,
    });
  });

  it("gives a one-word name none, and reads other names by their words", () => {
    expect(keywordSelection("sstudio", withMachines("Studio"))).toBeNull();
    expect(machineNamed("dpc", withMachines("dev-pc"))).toBe("dev-pc");
    expect(keywordSelection("ss", withMachines("Scott's"))).toBeNull();
    expect(machineNamed("smac", withMachines("Scott’s Mac"))).toBe("Scott’s Mac");
    expect(machineNamed("mm2", withMachines("Mac mini 2"))).toBe("Mac mini 2");
    expect(machineNamed("éпк", withMachines("Équipe ПК"))).toBe("Équipe ПК");
    // A short form with no letter is a number, never a setting.
    expect(keywordSelection("12", withMachines("1 2"))).toBeNull();
  });
});

describe("keywordSelection while lists load", () => {
  const sol = { id: "proj_sol", name: "sol" };
  const devPc = { id: "host_pc", name: "dev-pc", connected: true };
  const loaded: KeywordSources = { ...sources, projects: [sol], machines: [devPc] };

  it("applies a permission mode before anything has loaded", () => {
    expect(keywordSelection("full", {})).toEqual({ selection: { permissionMode: "full" } });
  });

  it("leaves every other word as text until each list before its match has loaded", () => {
    // No reasoning levels yet: `high` might be one, so no later list may claim it.
    expect(keywordSelection("high", { ...loaded, reasoningLevels: undefined })).toBeNull();
    // No stars yet: `sol` might be a starred model, so the project of that name waits.
    expect(keywordSelection("sol", { ...loaded, starredModels: undefined })).toBeNull();
    // A project needs the machines too, to tell a word that names both apart.
    expect(keywordSelection("dev-pc", { ...loaded, projects: undefined })).toBeNull();
    expect(keywordSelection("sol", { ...loaded, starredModels: [], machines: undefined })).toBe(
      null,
    );
  });

  it("decides once the lists have loaded", () => {
    const noStars = { ...loaded, starredModels: [], placementEditable: true };
    expect(keywordSelection("sol", noStars)).toEqual({
      selection: { projectId: "proj_sol" },
      place: true,
    });
    expect(keywordSelection("dev-pc", noStars)).toEqual({ machine: devPc, place: true });
  });
});

describe("completedKeywords", () => {
  const finished = (previous: string, next: string) =>
    completedKeywords(previous, draft(next)).map(({ word }) => word);

  it("finds the word a typed space finishes", () => {
    expect(finished("ship #high", "ship #high ")).toEqual(["high"]);
    expect(finished("#high", "#high")).toEqual([]);
  });

  it("finds every word in pasted text, repeats included, in draft order", () => {
    expect(finished("", "#auto #full #auto hello")).toEqual(["auto", "full", "auto"]);
  });

  it("leaves words the edit did not touch", () => {
    expect(finished("#foo bar", "#foo barr")).toEqual([]);
    expect(finished("x #foo bar", "x #foo bar #high ")).toEqual(["high"]);
    expect(finished("a #foo b", "az #foo b")).toEqual([]);
  });

  it("finds a word an edit split off or ended by deleting a character", () => {
    expect(finished("#highfoo", "#high foo")).toEqual(["high"]);
    expect(finished("#high, foo", "#high foo")).toEqual(["high"]);
    expect(finished("#high xfoo", "#high foo")).toEqual([]);
  });

  it("looks only at the words around the edit, not the whole draft", () => {
    const issues = "#5 ".repeat(2_000);
    let mentionReads = 0;
    const long = (text: string): ComposerDraftSnapshot => ({
      text,
      get mentions() {
        mentionReads += 1;
        return [];
      },
      attachments: [],
    });
    expect(completedKeywords(`${issues}fix`, long(`${issues}fix it`))).toEqual([]);
    expect(completedKeywords(`${issues}fix #high`, long(`${issues}fix #high `))).toMatchObject([
      { word: "high" },
    ]);
    // Each token checked against the mentions costs one read; the 2,000 issue numbers cost none.
    expect(mentionReads).toBe(1);
  });
});

describe("followEdit and standsAt", () => {
  const devPc = { word: "dev-pc", from: 16, to: 23 };
  const text = "Discuss #dev-pc #dev-pc now";

  it("moves an occurrence along with text added before it and keeps it for edits after it", () => {
    expect(followEdit(devPc, text, `Note: ${text}`)).toEqual({ ...devPc, from: 22, to: 29 });
    expect(followEdit(devPc, text, `${text} please`)).toEqual(devPc);
  });

  it("keeps an occurrence when a deletion before it could also line up across its #", () => {
    const placed = { word: "dev-pc", from: 5, to: 12 };
    expect(followEdit(placed, "#web #dev-pc ship it", "#dev-pc ship it")).toEqual({
      ...placed,
      from: 0,
      to: 7,
    });
  });

  it("loses an occurrence the edit touched, even when a copy of it remains", () => {
    expect(followEdit(devPc, text, "Discuss #dev-pc  now")).toBeNull();
    expect(followEdit(devPc, text, "Discuss #dev-pc #dev-pcx now")).toBeNull();
  });

  it("confirms only the whole token still standing there", () => {
    expect(standsAt(draft(text), devPc)).toBe(true);
    expect(standsAt(draft("Discuss #dev-pc x#dev-pc now"), { ...devPc, from: 17, to: 24 })).toBe(
      false,
    );
    expect(standsAt(draft("Discuss #dev-pc #dev-pcx now"), devPc)).toBe(false);
  });

  it("finds nothing in a long draft with no #", () => {
    const prose = "a".repeat(500_000);
    expect(completedKeywords(prose, draft(`${prose}b`))).toEqual([]);
  });
});

describe("spliceTyped", () => {
  it("marks nothing as typed that the keyboard did not put in", () => {
    const previous = ">#full\nrest";
    const input = { text: " ", start: () => 1 };
    const before = "1" + "0".repeat(previous.length - 1);
    for (const next of ["> #full\n\nrest", "> #full\n> rest"]) {
      const typed = spliceTyped(before, previous, next, input);
      expect(typed).toBe("1" + "0".repeat(next.length - 1));
    }
    expect(spliceTyped("00", "ab", "aXYb", { text: "XY", start: () => 1 })).toBe("0110");
  });
});
