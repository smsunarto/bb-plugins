import { expect, it } from "vitest";
import { modelLabel } from "./model-label";
import { scoreModelSearch } from "./model-search";

it.each(["codex", "acp-codex"])("formats only the display name for %s", (providerId) => {
  const name = modelLabel(providerId, "GPT-6.3-Astra");
  expect(name).toBe("GPT 6.3 Astra");
  const entry = { name, model: "internal-astra", providerName: "Codex", isFavorite: false };
  for (const query of ["gpt-6", "GPT 6.3 Astra", "internal-astra"]) {
    expect(scoreModelSearch(entry, query)).not.toBeNull();
  }
});

it("leaves other providers' names alone", () => {
  expect(modelLabel("acp-cursor", "GPT-6.3-Astra")).toBe("GPT-6.3-Astra");
});
