import { describe, expect, it } from "vite-plus/test";
import {
  detectKnownSecretToken,
  detectPastedSecrets,
  maskSecretValue,
  suggestUniqueVariableName,
} from "./secret-detect";

const TOKENS = {
  anthropic: ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz1234"].join("-"),
  openaiProj: ["sk", "proj", "abcdefghijklmnopqrstuvwxyz5678"].join("-"),
  openrouter: ["sk", "or", "v1", "abcdefghijklmnopqrstuvwxyz9012"].join("-"),
  githubPat: ["ghp", "1234567890abcdefghijklmno123456"].join("_"),
  stripeLive: ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz"].join("_"),
  stripeRestricted: ["rk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz"].join("_"),
  aws: ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
  linear: ["lin", "api", "1234567890abcdefghijklmnop"].join("_"),
  slackBot: ["xoxb", "123456789012", "123456789012", "abcdef123456"].join("-"),
  slackUser: ["xoxp", "123456789012", "123456789012", "zyxwvu987654"].join("-"),
  google: ["AIza", "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe"].join(""),
};

describe("secret-detect (t3-composer)", () => {
  it("detects provider keys and env assignments while leaving public vars and prose untouched", () => {
    const pasted = [
      "Use these for local dev:",
      TOKENS.anthropic,
      `export GITHUB_TOKEN=${TOKENS.githubPat}`,
      `VITE_API_KEY=${TOKENS.google}`,
      `NEXT_PUBLIC_STRIPE_API_KEY=${TOKENS.stripeLive}`,
      "CUSTOM_SECRET=my_super_secret_value_123",
      "Done!",
    ].join("\n");

    const result = detectPastedSecrets(pasted);
    expect(result.hasSecrets).toBe(true);
    expect(result.secrets.map((secret) => secret.name)).toEqual([
      "ANTHROPIC_API_KEY",
      "GITHUB_TOKEN",
      "CUSTOM_SECRET",
    ]);
    expect(result.secrets[0]?.masked).toBe("sk-ant-•••1234");
    expect(result.remainingText).toBe(
      [
        "Use these for local dev:",
        `VITE_API_KEY=${TOKENS.google}`,
        `NEXT_PUBLIC_STRIPE_API_KEY=${TOKENS.stripeLive}`,
        "Done!",
      ].join("\n"),
    );
  });

  it("recognizes OpenAI, OpenRouter, Stripe, AWS, Linear, Slack, Google bare tokens", () => {
    expect(detectKnownSecretToken(TOKENS.openaiProj)?.defaultName).toBe("OPENAI_API_KEY");
    expect(detectKnownSecretToken(TOKENS.openrouter)?.defaultName).toBe("OPENROUTER_API_KEY");
    expect(detectKnownSecretToken(TOKENS.stripeLive)?.defaultName).toBe("STRIPE_SECRET_KEY");
    expect(detectKnownSecretToken(TOKENS.stripeRestricted)?.defaultName).toBe(
      "STRIPE_RESTRICTED_KEY",
    );
    expect(detectKnownSecretToken(TOKENS.aws)?.defaultName).toBe("AWS_ACCESS_KEY_ID");
    expect(detectKnownSecretToken(TOKENS.linear)?.defaultName).toBe("LINEAR_API_KEY");
    expect(detectKnownSecretToken(TOKENS.slackBot)?.defaultName).toBe("SLACK_BOT_TOKEN");
    expect(detectKnownSecretToken(TOKENS.slackUser)?.defaultName).toBe("SLACK_USER_TOKEN");
    expect(detectKnownSecretToken(TOKENS.google)?.defaultName).toBe("GOOGLE_API_KEY");
    expect(maskSecretValue(TOKENS.anthropic)).toBe("sk-ant-•••1234");
    expect(suggestUniqueVariableName("OPENAI_API_KEY", new Set(["OPENAI_API_KEY"]))).toBe(
      "OPENAI_API_KEY_2",
    );
  });
});
