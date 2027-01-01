/** The stylesheet GenUI's blocks need in a Chromium test page. Needs `installDom()` first. */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pageCss } from "@bb-plugins/testing/page-css";

const ROOT = resolve(import.meta.dirname, "../../..");

/** Every class the blocks' source names, since a block opened or pressed takes some it did not first draw. */
export async function blockCss(): Promise<string> {
  const classes = document.createElement("i");
  classes.className = ["plugins/genui/src/app", "packages/ui/src"]
    .flatMap((dir) =>
      readdirSync(resolve(ROOT, dir), { recursive: true, encoding: "utf8" }).map((name) =>
        resolve(ROOT, dir, name),
      ),
    )
    .filter((path) => /(?<!\.test|\.generated)\.tsx?$/u.test(path))
    .flatMap((path) => readFileSync(path, "utf8").split(/[\s"'`]+/u))
    .join(" ");
  return pageCss(classes.outerHTML);
}
