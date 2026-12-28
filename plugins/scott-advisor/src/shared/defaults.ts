import type { AdvisorModel } from "./contract.ts";

const FABLE: AdvisorModel = {
  providerId: "claude-code",
  model: "claude-fable-5-2",
  reasoningLevel: "high",
};
const NEON: AdvisorModel = {
  providerId: "acp-antigravity",
  model: "gemini-4-neon",
  reasoningLevel: "high",
};

/** The agents that have an advisor until the user turns it off. */
export const ON_BY_DEFAULT: readonly string[] = ["claude-code", "codex"];

/** What the advisor of the agent `providerId` runs on until the user picks something else. */
export const defaultModel = (providerId: string): AdvisorModel =>
  providerId === "claude-code" ? FABLE : NEON;
