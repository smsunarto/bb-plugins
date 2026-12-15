import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const pin = "65fb1ebed16abab804787e23941eae0e6b0551c1";
const repo = process.argv[2];
function check(path, expected) {
  const url = new URL("./prompts/" + path, import.meta.url);
  if (process.argv[3] === "--extract") writeFileSync(url, expected);
  assert.ok(readFileSync(url).equals(expected), path);
  console.log("PASS", path);
}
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
