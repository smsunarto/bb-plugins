#!/usr/bin/env node
// A stand-in for `hookdeck listen --output compact`, for tests and the test
// instance. It prints the lines hookdeck-cli prints at commit a02b386
// (pkg/listen/printer.go, pkg/listen/proxy/renderer_simple.go) and forwards
// deliveries the way the real CLI does: Linear's headers and body unchanged,
// plus X-Hookdeck-* headers. No network beyond the local listener.
//
// It keeps its state beside the --hookdeck-config file it is given, because
// the plugin passes the child an allowlisted environment:
//   calls.jsonl        one line per run: argv, and whether HOOKDECK_API_KEY was set
//   deliver-*.json     {body, headers} to forward; renamed to *.sent once sent
// HOOKDECK_API_KEY "fake-rejected-key" exits 1 the way an invalid key does.
import { appendFileSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";

const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
};
const [command, port, source] = argv;
const path = flag("--path") ?? "/";
const config = flag("--hookdeck-config");
const dir = config ? dirname(config) : process.cwd();
const key = process.env.HOOKDECK_API_KEY ?? "";

appendFileSync(
  join(dir, "calls.jsonl"),
  `${JSON.stringify({ argv, hasKey: key !== "", envKeys: Object.keys(process.env).sort(), pid: process.pid })}\n`,
);

if (command !== "listen") {
  console.error(`unknown command ${command}`);
  process.exit(2);
}
if (key === "fake-rejected-key") {
  console.log("ERROR: error while authenticating with Hookdeck: API key is invalid or expired");
  process.exit(1);
}

const url = `http://localhost:${port}${path}`;
console.log("Listening on 1 source • 1 connection");
console.log("");
console.log(source);
console.log(`│  Requests to → https://hkdk.events/fake-${source}`);
console.log(`└─ Forwards to → ${url} (cli-${source})`);
console.log("");
console.log("Connected. Waiting for events...");
console.log("");

let event = 0;
async function deliverPending() {
  for (const name of readdirSync(dir)
    .filter((n) => /^deliver-.*\.json$/.test(n))
    .sort()) {
    const file = join(dir, name);
    let delivery;
    try {
      delivery = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue; // Still being written; the next pass reads it.
    }
    const { body, headers } = delivery;
    renameSync(file, `${file}.sent`);
    event += 1;
    const id = `evt_fake${event}`;
    const started = Date.now();
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          ...headers,
          "X-Hookdeck-EventID": id,
          "X-Hookdeck-Attempt-Count": "1",
          "X-Hookdeck-Source-Name": source,
        },
        body,
      });
      await response.text();
      const time = new Date().toTimeString().slice(0, 8);
      console.log(
        `${time} [${response.status}] POST ${url} (${Date.now() - started}ms) → https://dashboard.hookdeck.com/events/${id}`,
      );
    } catch (error) {
      console.log(
        `${new Date().toTimeString().slice(0, 8)} [ERROR] Failed to POST: ${error.message}`,
      );
    }
  }
}

// One pass at a time: overlapping passes would race on the same file.
let busy = false;
const timer = setInterval(() => {
  if (busy) return;
  busy = true;
  void deliverPending().finally(() => {
    busy = false;
  });
}, 50);
process.on("SIGTERM", () => {
  clearInterval(timer);
  process.exit(0);
});
