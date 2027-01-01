import { expect, it } from "vite-plus/test";
import { modelLabel } from "./model-label";
import { scoreModelSearch } from "./model-search";

it.each(["codex", "acp-codex", "acp-codex-acp"])(
  "formats only the display name for %s",
  (providerId) => {
    const name = modelLabel(providerId, "GPT-6.3-Astra");
    expect(name).toBe("GPT 6.3 Astra");
    const entry = { name, model: "internal-astra", providerName: "Codex", isFavorite: false };
    for (const query of ["gpt-6", "GPT 6.3 Astra", "internal-astra"]) {
      expect(scoreModelSearch(entry, query)).not.toBeNull();
    }
  },
);

it.each(["acp-cursor", "acp-codexlike", "mycodex-acp"])("leaves %s names alone", (providerId) => {
  expect(modelLabel(providerId, "GPT-6.3-Astra")).toBe("GPT-6.3-Astra");
});
