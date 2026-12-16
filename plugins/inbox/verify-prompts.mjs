import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { parseArgs } from "node:util";

// node verify-prompts.mjs [agentbox-checkout] [--bundle unpacked-asar] [--extract]
const {
  positionals,
  values: { bundle, extract },
} = parseArgs({
  allowPositionals: true,
  options: {
    bundle: { type: "string" },
    extract: { type: "boolean" },
  },
});
const [repo] = positionals;
assert.ok(
  positionals.length <= 1 && (repo || bundle),
  "Provide an agentbox checkout or --bundle <unpacked-asar>",
);
const checked = new Set();

function check(path, expected) {
  assert.ok(!checked.has(path), "Duplicate prompt: " + path);
  checked.add(path);
  const url = new URL("./prompts/" + path, import.meta.url);
  if (extract) writeFileSync(url, expected);
  assert.ok(readFileSync(url).equals(expected), path);
  console.log("PASS", path);
}
if (repo) {
  const pin = "65fb1ebed16abab804787e23941eae0e6b0551c1";
  const blob = (path) => execFileSync("git", ["-C", repo, "show", pin + ":" + path]);
  for (const name of ["adhd-mode", "message-rules", "worker", "writing-rules"]) {
    const path = "briefs/" + name + ".md";
    check(path, blob(path));
  }
  // Retain original quoting, interpolation and line breaks. Never evaluate upstream code.
  for (const [name, path, start, end] of [
    ["catch-up", "main/catch-up.mts", 53, 75],
    ["naming", "main/row-label.mts", 156, 177],
    ["message-priority", "main/message-priority.mts", 78, 88],
    ["task-priority", "main/task-priority.mts", 50, 61],
    ["learning", "main/teammates.mts", 820, 826],
    ["routing", "shared/auto-route.mts", 128, 180],
    ["offer", "shared/auto-route.mts", 237, 249],
  ]) {
    const lines = blob(path)
      .toString()
      .split("\n")
      .slice(start - 1, end);
    check(
      name + ".txt",
      Buffer.from(["// " + path + ":" + start + "-" + end, ...lines, ""].join("\n")),
    );
  }
}
if (bundle) {
  const metadata = JSON.parse(readFileSync(join(bundle, "package.json"), "utf8"));
  assert.equal(metadata.name, "agentbox-app");
  assert.equal(metadata.version, "0.1.69");
  const sources = JSON.parse(
    readFileSync(new URL("./bundle-prompts.json", import.meta.url), "utf8"),
  );
  // Hash entire source files before extracting anything. Only read data from the bundle.
  const verified = Object.entries(sources).map(([path, { sha256, excerpts }]) => {
    const bytes = readFileSync(join(bundle, path));
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      sha256,
      "SHA-256 mismatch: " + path,
    );
    return { path, bytes, excerpts };
  });
  for (const { path, bytes, excerpts } of verified) {
    const offsets = [0];
    for (const [i, byte] of bytes.entries()) if (byte === 10) offsets.push(i + 1);
    for (const [name, [first, last = first]] of Object.entries(excerpts)) {
      assert.ok(first >= 1 && last >= first && last < offsets.length, "Invalid lines: " + name);
      const header = Buffer.from(`// Dream 0.1.69 bundle: ${path}:${first}-${last}\n`);
      check(
        name + ".txt",
        Buffer.concat([header, bytes.subarray(offsets[first - 1], offsets[last])]),
      );
    }
  }
  console.log("Verified SHA-256 for", verified.length, "Dream 0.1.69 sources");
}
console.log("Verified", checked.size, "prompt files");
