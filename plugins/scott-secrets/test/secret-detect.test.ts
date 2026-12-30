import { describe, expect, test } from "vite-plus/test";
import {
  detectKnownSecretToken,
  detectPastedSecrets,
  isPublicEnvName,
  isSecretVariableName,
  isValidSecretVariableName,
  maskSecretValue,
  suggestUniqueVariableName,
} from "../src/shared/secret-detect.ts";

const TOKENS = {
  anthropic: ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz1234"].join("-"),
  openaiLegacy: ["sk", "1234567890abcdefghijklmnop1234"].join("-"),
  openaiProj: ["sk", "proj", "abcdefghijklmnopqrstuvwxyz5678"].join("-"),
  openrouter: ["sk", "or", "v1", "abcdefghijklmnopqrstuvwxyz9012"].join("-"),
  githubPat: ["ghp", "1234567890abcdefghijklmno123456"].join("_"),
  githubOauth: ["gho", "1234567890abcdefghijklmno654321"].join("_"),
  githubFine: ["github", "pat", "11ABCDEFG0123456789", "abcdefghijklm"].join("_"),
  stripeLive: ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz"].join("_"),
  stripeRestricted: ["rk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz"].join("_"),
  aws: ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
  linear: ["lin", "api", "1234567890abcdefghijklmnop"].join("_"),
  slackBot: ["xoxb", "123456789012", "123456789012", "abcdef123456"].join("-"),
  slackUser: ["xoxp", "123456789012", "123456789012", "zyxwvu987654"].join("-"),
  google: ["AIza", "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe"].join(""),
  webhook: ["whsec", "customvalue123456"].join("_"),
};

describe("detectKnownSecretToken", () => {
  test("recognizes all supported provider token formats and suggests default names", () => {
    expect(detectKnownSecretToken(TOKENS.anthropic)).toMatchObject({
      defaultName: "ANTHROPIC_API_KEY",
      provider: "Anthropic",
    });
    expect(detectKnownSecretToken(TOKENS.openaiLegacy)).toMatchObject({
      defaultName: "OPENAI_API_KEY",
      provider: "OpenAI",
    });
    expect(detectKnownSecretToken(TOKENS.openaiProj)).toMatchObject({
      defaultName: "OPENAI_API_KEY",
      provider: "OpenAI",
    });
    expect(detectKnownSecretToken(TOKENS.openrouter)).toMatchObject({
      defaultName: "OPENROUTER_API_KEY",
      provider: "OpenRouter",
    });
    expect(detectKnownSecretToken(TOKENS.githubPat)).toMatchObject({
      defaultName: "GITHUB_TOKEN",
      provider: "GitHub",
    });
    expect(detectKnownSecretToken(TOKENS.githubOauth)).toMatchObject({
      defaultName: "GITHUB_TOKEN",
      provider: "GitHub",
    });
    expect(detectKnownSecretToken(TOKENS.githubFine)).toMatchObject({
      defaultName: "GITHUB_TOKEN",
      provider: "GitHub",
    });
    expect(detectKnownSecretToken(TOKENS.stripeLive)).toMatchObject({
      defaultName: "STRIPE_SECRET_KEY",
      provider: "Stripe",
    });
    expect(detectKnownSecretToken(TOKENS.stripeRestricted)).toMatchObject({
      defaultName: "STRIPE_RESTRICTED_KEY",
      provider: "Stripe",
    });
    expect(detectKnownSecretToken(TOKENS.aws)).toMatchObject({
      defaultName: "AWS_ACCESS_KEY_ID",
      provider: "AWS",
    });
    expect(detectKnownSecretToken(TOKENS.linear)).toMatchObject({
      defaultName: "LINEAR_API_KEY",
      provider: "Linear",
    });
    expect(detectKnownSecretToken(TOKENS.slackBot)).toMatchObject({
      defaultName: "SLACK_BOT_TOKEN",
      provider: "Slack",
    });
    expect(detectKnownSecretToken(TOKENS.slackUser)).toMatchObject({
      defaultName: "SLACK_USER_TOKEN",
      provider: "Slack",
    });
    expect(detectKnownSecretToken(TOKENS.google)).toMatchObject({
      defaultName: "GOOGLE_API_KEY",
      provider: "Google",
    });
  });

  test("ignores short or placeholder tokens", () => {
    expect(detectKnownSecretToken("sk-ant-...")).toBeNull();
    expect(detectKnownSecretToken("sk-short")).toBeNull();
    expect(detectKnownSecretToken("hello world")).toBeNull();
    expect(detectKnownSecretToken("AKIA1234")).toBeNull();
  });
});

describe("maskSecretValue", () => {
  test("preserves known prefixes and last 4 characters", () => {
    expect(maskSecretValue(TOKENS.anthropic)).toBe("sk-ant-•••1234");
    expect(maskSecretValue(TOKENS.openaiProj)).toBe("sk-proj-•••5678");
    expect(maskSecretValue(TOKENS.githubPat)).toBe("ghp_•••3456");
    expect(maskSecretValue("my-custom-secret-9999")).toBe("my-•••9999");
    expect(maskSecretValue("s3cr3t")).toBe("•••cr3t");
    expect(maskSecretValue("tiny")).toBe("••••");
  });
});

describe("detectPastedSecrets", () => {
  test("parses bare tokens, NAME=value, and export NAME=value while preserving prose", () => {
    const pasted = [
      "Please set up staging with these keys:",
      TOKENS.anthropic,
      `export CUSTOM_API_KEY="${TOKENS.openaiProj}"`,
      `DB_PASSWORD='super-secret-password'`,
      `WEBHOOK_SECRET=${TOKENS.webhook} # prod webhook`,
      "And restart the worker afterwards.",
    ].join("\n");

    const result = detectPastedSecrets(pasted);
    expect(result.hasSecrets).toBe(true);
    expect(
      result.secrets.map((s) => ({ name: s.name, source: s.source, provider: s.provider })),
    ).toEqual([
      { name: "ANTHROPIC_API_KEY", source: "bare", provider: "Anthropic" },
      { name: "CUSTOM_API_KEY", source: "assignment", provider: "OpenAI" },
      { name: "DB_PASSWORD", source: "assignment", provider: null },
      { name: "WEBHOOK_SECRET", source: "assignment", provider: null },
    ]);
    expect(result.secrets[2]?.value).toBe("super-secret-password");
    expect(result.secrets[3]?.value).toBe(TOKENS.webhook);
    expect(result.remainingText).toBe(
      "Please set up staging with these keys:\nAnd restart the worker afterwards.",
    );
  });

  test("explicitly skips public env variables even if named like keys or containing tokens", () => {
    const pasted = [
      `VITE_API_KEY=${TOKENS.google}`,
      `NEXT_PUBLIC_STRIPE_SECRET_KEY=${TOKENS.stripeLive}`,
      "PUBLIC_AUTH_TOKEN=abcdef1234567890",
      "REACT_APP_API_KEY=abcdef1234567890",
      "NODE_ENV=production",
      "PORT=3000",
    ].join("\n");

    const result = detectPastedSecrets(pasted);
    expect(result.hasSecrets).toBe(false);
    expect(result.secrets).toEqual([]);
    expect(result.remainingText).toBe(pasted);
  });

  test("skips placeholder values and non-secret prose assignments", () => {
    const pasted = [
      "OPENAI_API_KEY=<your-api-key>",
      "STRIPE_SECRET=${STRIPE_SECRET}",
      "MY_TOKEN=placeholder",
      "AUTH_PASSWORD=please ask ops for the password",
      "API_KEY=short",
    ].join("\n");

    const result = detectPastedSecrets(pasted);
    expect(result.hasSecrets).toBe(false);
    expect(result.remainingText).toBe(pasted);
  });

  test("deduplicates identical secrets and suffixes colliding bare token names", () => {
    const secondAnthropic = ["sk", "ant", "api03", "zyxwvutsrqponmlkjihgfedcba9876"].join("-");
    const pasted = [TOKENS.anthropic, TOKENS.anthropic, secondAnthropic].join("\n");

    const result = detectPastedSecrets(pasted);
    expect(result.secrets).toHaveLength(2);
    expect(result.secrets[0]?.name).toBe("ANTHROPIC_API_KEY");
    expect(result.secrets[1]?.name).toBe("ANTHROPIC_API_KEY_2");
    expect(result.remainingText).toBe("");
  });

  test("respects existingNames when suggesting names for bare tokens", () => {
    const result = detectPastedSecrets(TOKENS.anthropic, {
      existingNames: new Set(["ANTHROPIC_API_KEY"]),
    });
    expect(result.secrets[0]?.name).toBe("ANTHROPIC_API_KEY_2");
  });

  test("validates variable names and public env prefixes", () => {
    expect(isValidSecretVariableName("OPENAI_API_KEY")).toBe(true);
    expect(isValidSecretVariableName("123_BAD")).toBe(false);
    expect(isValidSecretVariableName("BAD-NAME")).toBe(false);
    expect(isPublicEnvName("VITE_TOKEN")).toBe(true);
    expect(isPublicEnvName("next_public_api_key")).toBe(true);
    expect(isSecretVariableName("VITE_API_KEY")).toBe(false);
    expect(isSecretVariableName("SERVICE_PRIVATE_KEY")).toBe(true);
    expect(suggestUniqueVariableName("API_KEY", new Set(["API_KEY", "API_KEY_2"]))).toBe(
      "API_KEY_3",
    );
  });
});
