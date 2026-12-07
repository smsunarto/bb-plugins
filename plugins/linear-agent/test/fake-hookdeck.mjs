#!/usr/bin/env node
// A stand-in for `hookdeck listen --output compact`, for tests and the test
// instance. It prints the lines hookdeck-cli prints at commit a02b386
// (pkg/listen/printer.go, pkg/listen/proxy/renderer_simple.go) and forwards
// deliveries the way the real CLI does: Linear's headers and body unchanged,
// plus X-Hookdeck-* headers. No network beyond the local listener.
//
// It keeps its state beside the --hookdeck-config file it is given (or beside
// HOME, for `--version`), because the plugin passes the child an allowlisted
// environment:
//   calls.jsonl        one line per listen run: argv, whether HOOKDECK_API_KEY was set, pid
//   deliver-*.json     {body, headers, method?, query?, source?} to forward; renamed to
//                      *.sent once sent. `method` GET with `query` is a browser
//                      redirect to the Source `source`, forwarded with its query,
//                      as the real CLI forwards it (seen with hookdeck-cli 3.2.0)
//   fake-version       what `--version` reports; 3.2.0 when absent
//   fake-launcher      present: run as npm installs it, a Node launcher that
//                      starts the "native" CLI as a child (bin/hookdeck.js in
//                      hookdeck-cli v3.2.0) and records its own pid in launcher.pid
//   fake-quiet         present: print no "Connected." line, as v2.5.0 does when piped
// HOOKDECK_API_KEY "fake-rejected-key" exits 1 the way an invalid key does.
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
};
const [command, port, source, connection] = argv;
// Without --path the CLI forwards to its connection's CLI path, which the plugin sets.
const path = flag("--path") ?? "/linear/webhook";
const config = flag("--hookdeck-config");
const dir = config ? dirname(config) : dirname(process.env.HOME ?? process.cwd());
const key = process.env.HOOKDECK_API_KEY ?? "";

if (command === "--version") {
  const file = join(dir, "fake-version");
  const version = existsSync(file) ? readFileSync(file, "utf8").trim() : "3.2.0";
  console.log(`hookdeck version ${version}`);
  process.exit(0);
}

if (existsSync(join(dir, "fake-launcher")) && !process.env.FAKE_NATIVE) {
  writeFileSync(join(dir, "launcher.pid"), String(process.pid));
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...argv], {
    stdio: "inherit",
    env: { ...process.env, FAKE_NATIVE: "1" },
  });
  process.exit(child.status ?? 1);
}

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
// "a,b" listens on both Sources, as the real CLI does.
const sources = (source ?? "").split(",");
console.log(
  `Listening on ${sources.length} source${sources.length === 1 ? "" : "s"} • ${sources.length} connection${sources.length === 1 ? "" : "s"}`,
);
console.log("");
for (const name of sources) {
  console.log(name);
  console.log(`│  Requests to → https://hkdk.events/fake-${name}`);
  console.log(`└─ Forwards to → ${url} (${connection ?? `cli-${name}`})`);
  console.log("");
}
if (!existsSync(join(dir, "fake-quiet"))) console.log("Connected. Waiting for events...");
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
    const { body, headers, method = "POST", query = "", source: to = sources[0] } = delivery;
    renameSync(file, `${file}.sent`);
    // Hookdeck forwards only what reaches a Source the CLI listens on.
    if (!sources.includes(to)) continue;
    const target = `${url}${query ? `?${query}` : ""}`;
    event += 1;
    const id = `evt_fake${event}`;
    const started = Date.now();
    try {
      const response = await fetch(target, {
        method,
        headers: {
          ...headers,
          "X-Hookdeck-EventID": id,
          "X-Hookdeck-Attempt-Count": "1",
          "X-Hookdeck-Source-Name": to,
        },
        ...(method === "GET" ? {} : { body }),
      });
      await response.text();
      const time = new Date().toTimeString().slice(0, 8);
      console.log(
        `${time} [${response.status}] ${method} ${target} (${Date.now() - started}ms) → https://dashboard.hookdeck.com/events/${id}`,
      );
    } catch (error) {
      // The real CLI's error names the whole URL, query included.
      console.log(
        `${new Date().toTimeString().slice(0, 8)} [ERROR] Failed to ${method}: ${method} "${target}": ${error.message}`,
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
  // A line that arrives after the plugin stopped this run must not reach its status.
  console.log(`│  Requests to → https://hkdk.events/late-${source}`);
  process.exit(0);
});
