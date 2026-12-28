/**
 * BB's watcher and direct builds also write dist/. Moon checks the set of
 * output paths on a local hit, so an overwrite can look unchanged. Keep a
 * required output beside the install, outside the published files. Removing
 * only that receipt makes Moon restore the entire matching build from CAS.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

function digest(dist: string): string {
  const hash = createHash("sha256");
  for (const file of [...new Bun.Glob("**/*").scanSync({ cwd: dist, onlyFiles: true })].sort()) {
    const data = readFileSync(join(dist, file));
    hash.update(JSON.stringify([file, data.length])).update(data);
  }
  return hash.digest("hex");
}

export function checkBuild(dir: string, mode: "verify" | "record"): void {
  const dist = join(dir, "dist");
  const receipt = join(dir, "node_modules/.cache/moon-dist.sha256");
  if (mode === "record") {
    mkdirSync(dirname(receipt), { recursive: true });
    writeFileSync(receipt, digest(dist));
  } else if (
    existsSync(receipt) &&
    (!existsSync(dist) || readFileSync(receipt, "utf8") !== digest(dist))
  ) {
    unlinkSync(receipt);
  }
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode !== "record" && mode !== "verify") throw new Error("Expected record or verify");
  checkBuild(process.cwd(), mode);
}
