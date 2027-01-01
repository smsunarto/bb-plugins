import { describe, expect, it } from "vite-plus/test";
import type { ComposerDraftSnapshot, ComposerMention } from "@get-bb/plugin-sdk/app";
import { standsAt } from "./setting-keywords";

const draft = (text: string, mentions: ComposerMention[] = []): ComposerDraftSnapshot => ({
  text,
  mentions,
  attachments: [],
});

describe("followEdit and standsAt", () => {
  const devPc = { word: "dev-pc", from: 16, to: 23 };
  const text = "Discuss #dev-pc #dev-pc now";

  it("confirms only the whole token still standing there", () => {
    expect(standsAt(draft(text), devPc)).toBe(true);
    expect(standsAt(draft("Discuss #dev-pc x#dev-pc now"), { ...devPc, from: 17, to: 24 })).toBe(
      false,
    );
    expect(standsAt(draft("Discuss #dev-pc #dev-pcx now"), devPc)).toBe(false);
  });
});
