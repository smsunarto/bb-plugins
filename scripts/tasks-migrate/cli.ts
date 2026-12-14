import { mkdirSync, readFileSync, realpathSync, existsSync, rmSync } from "node:fs";
import { join, dirname, resolve, basename, sep } from "node:path";
import { parseArgs } from "node:util";
import { exportTasks, save } from "./export.ts";
import { preflight } from "./preflight.ts";
import { verifyManifest } from "./verify.ts";

function read(path: string) {
  return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}
function canonical(path: string): string {
  const abs = resolve(path);
  return existsSync(abs) ? realpathSync(abs) : join(canonical(dirname(abs)), basename(abs));
}
export function run([command, ...args]: string[]) {
  const string = { type: "string" } as const,
    boolean = { type: "boolean" } as const;
  const { values: v } = parseArgs({
    args,
    options: {
      "tasks-db": string,
      "blobs-dir": string,
      "out-dir": string,
      "page-size": string,
      "copy-blobs": boolean,
      export: string,
      "export-meta": string,
      "captain-db": string,
      "captain-deps": string,
      "team-map": string,
      "include-closed": string,
      "include-closed-parents": boolean,
      "oversize-policy": string,
      manifest: string,
    },
  });
  function need(k: keyof typeof v) {
    const value = v[k];
    if (typeof value !== "string" || !value) throw Error("Missing --" + k);
    return value;
  }
  if (command === "verify-manifest")
    return verifyManifest(JSON.parse(read(need("manifest"))), read(need("export")));
  if (command !== "export" && command !== "preflight")
    throw Error("Expected export, preflight or verify-manifest");
  const out = canonical(
    v["out-dir"] ?? (command === "export" ? need("out-dir") : dirname(need("export"))),
  );
  function prepareOutput() {
    const root = command === "export" ? canonical(need("blobs-dir")) : undefined;
    if (
      root &&
      (out === root ||
        out.startsWith(root + sep) ||
        (v["copy-blobs"] && (root === join(out, "blobs") || existsSync(join(out, "blobs")))))
    )
      throw Error("Use a separate backup directory with no existing blobs");
    const targets =
      command === "export"
        ? ["export.ndjson", "export-meta.json"]
        : ["preflight.json", "plan.json"];
    for (const source of [
      v["tasks-db"],
      v["captain-db"],
      v.export,
      v["export-meta"],
      v["team-map"],
      v["captain-deps"],
    ]) {
      if (
        source &&
        targets.some(
          (name) => join(out, name) === resolve(source) || join(out, name) === canonical(source),
        )
      )
        throw Error("Output overlaps source");
    }
    mkdirSync(out, { recursive: true, mode: 0o700 });
  }
  prepareOutput();
  if (command === "export") {
    const { digest, totalTasks, pageCount } = exportTasks(
      need("tasks-db"),
      need("blobs-dir"),
      out,
      Number(v["page-size"] ?? 100),
      v["copy-blobs"],
    );
    return { digest, totalTasks, pageCount };
  }
  const path = join(out, "plan.json");
  rmSync(path, { force: true });
  const reportPath = join(out, "preflight.json");
  try {
    const policy = v["oversize-policy"] ?? "fail";
    if (policy !== "fail" && policy !== "archive-note") throw Error("Invalid oversize-policy");
    const { report, plan } = preflight(
      read(need("export")),
      JSON.parse(read(need("export-meta"))),
      JSON.parse(read(need("team-map"))),
      {
        exportDir: dirname(need("export")),
        policy,
        captainDb: v["captain-db"],
        deps: v["captain-deps"] ? JSON.parse(read(v["captain-deps"])) : undefined,
        include: v["include-closed"]?.split(",").map((k) => k.trim()),
        parents: v["include-closed-parents"],
      },
    );
    save(reportPath, JSON.stringify(report, null, 2));
    if (plan) save(path, JSON.stringify(plan, null, 2));
    return report;
  } catch (error) {
    save(reportPath, JSON.stringify({ blocked: true, errors: [String(error)] }));
    throw error;
  }
}
if (import.meta.main) {
  try {
    const result = run(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if ("blocked" in result && result.blocked) process.exitCode = 1;
  } catch (error) {
    console.error(String(error));
    process.exitCode = 1;
  }
}
