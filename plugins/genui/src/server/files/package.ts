import path from "node:path";
import { instructionFiles } from "@bb-plugins/instructions";

const packageRoot = instructionFiles(import.meta.url).root;

/** A path in this plugin's package, from the source tree and from the built bundle alike. */
export function packagePath(...parts: string[]): string {
  return path.join(packageRoot, ...parts);
}
