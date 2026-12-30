import { describe, expect, test } from "vite-plus/test";
import { removeServer, SettingsEditError } from "./settings-file.ts";

describe("removeServer in JSON settings", () => {
  const settings = `{
  "numStartups": 12345678901234567890,
  "mcpServers": {
    "first": { "type": "http", "url": "https://one.example.com/mcp" },
    "second": {
      "type": "http",
      "url": "https://two.example.com/mcp",
      "headers": { "Authorization": "Bearer \\"}{\\"" }
    },
    "third": { "command": "npx", "args": ["-y", "tool"] }
  },
  "projects": { "/work": { "mcpServers": { "second": { "url": "https://kept.example.com" } } } }
}
`;
  test.each(["first", "second", "third"])("cuts only %s", (name) => {
    const next = removeServer(settings, "claude-user", name);
    const expected = JSON.parse(settings) as { mcpServers: Record<string, unknown> };
    delete expected.mcpServers[name];
    expect(JSON.parse(next)).toEqual(expected);
    // Text no parser would keep, such as a number past 2^53, is untouched.
    expect(next).toContain("12345678901234567890");
    expect(next).toContain("https://kept.example.com");
  });
  test("leaves an empty object after the last server", () => {
    expect(removeServer(`{"mcpServers":{"a":{"url":"x"}},"b":1}`, "cursor", "a")).toBe(
      `{"mcpServers":{},"b":1}`,
    );
  });
  test("keeps comments and trailing commas in OpenCode settings", () => {
    const text = `{
  // models
  "mcp": {
    "keep": { "type": "remote", "url": "https://k.example.com" }, // mine
    "drop": { "type": "remote", "url": "https://d.example.com" },
  },
}`;
    const next = removeServer(text, "opencode", "drop");
    expect(next).toContain("// models");
    expect(next).toContain('"keep"');
    expect(next).not.toContain("drop");
    expect(next).not.toContain("d.example.com");
  });
  test("reads OpenCode's nested servers object", () => {
    const next = removeServer(`{"mcp":{"servers":{"a":{},"b":{}}}}`, "opencode", "a");
    expect(JSON.parse(next)).toEqual({ mcp: { servers: { b: {} } } });
  });
  test("refuses a server that is not there", () => {
    expect(() => removeServer(settings, "claude-user", "missing")).toThrow(SettingsEditError);
  });
});

describe("removeServer in Codex settings", () => {
  const config = `model = "gpt-6.2-sol"

[mcp_servers.docs]
url = "https://docs.example.com/mcp"

[mcp_servers.docs.http_headers]
Authorization = "Bearer [x]"

# Tickets
[mcp_servers."issue tracker"]
command = "npx"
args = [
  "-y",
  "tracker",
]

[profiles.fast]
model = "gpt-6-luna"
`;
  test("cuts a server with its sub-tables and keeps the next table's comment", () => {
    const next = removeServer(config, "codex-config", "docs");
    expect(next).toBe(
      config.slice(0, config.indexOf("[mcp_servers.docs]")) +
        config.slice(config.indexOf("# Tickets")),
    );
  });
  test("cuts a quoted name with a multi-line list", () => {
    const next = removeServer(config, "codex-config", "issue tracker");
    expect(next).not.toContain("tracker");
    expect(next).toContain("[profiles.fast]");
    expect(next).toContain("[mcp_servers.docs.http_headers]");
  });
  test("refuses an inline table it can't cut", () => {
    expect(() =>
      removeServer(`[mcp_servers]\ndocs = { url = "x" }\n`, "codex-config", "docs"),
    ).toThrow(SettingsEditError);
  });
  test("does not touch a server whose name only starts the same", () => {
    const text = `[mcp_servers.docs]\nurl = "a"\n[mcp_servers.docs-two]\nurl = "b"\n`;
    expect(removeServer(text, "codex-config", "docs")).toBe(`[mcp_servers.docs-two]\nurl = "b"\n`);
  });
});
