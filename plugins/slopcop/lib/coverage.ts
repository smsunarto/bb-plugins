import { createHash } from "node:crypto";
import path from "node:path";
import { SKILL_DIR } from "./dispatch";

/** Reviews that rightly launched no lenses. */
const WITHOUT_LENSES = ["premise-only", "no-code"];

/** The code `scripts/lens_reports.py` prints once every lens has reported. */
export function coverageCode(headSha: string): string {
  return createHash("sha256")
    .update(`slopcop-coverage:${headSha.toLowerCase()}`)
    .digest("hex")
    .slice(0, 12);
}

/**
 * Why a full review may not post yet, or null when it may. An agent loses count
 * of eleven lenses and posts before the last one, so it has to show the check.
 */
export function coverageProblem(coverage: string | undefined, headSha: string): string | null {
  const given = coverage?.trim() ?? "";
  if (WITHOUT_LENSES.includes(given) || given === coverageCode(headSha)) return null;
  const script = path.join(SKILL_DIR, "scripts", "lens_reports.py");
  return `${given === "" ? "--coverage is missing" : `--coverage '${given}' is not the code for ${headSha}`}, so nothing was posted. Run \`python3 "${script}" <prompts_dir>\`: it names the lenses that have not reported, or prints the code. Use ${WITHOUT_LENSES.map((value) => `\`${value}\``).join(" or ")} only for a review that rightly launched no lenses.`;
}
