import { routing } from "./routing.ts";
import { reports } from "./reports.ts";
import { reviews } from "./review.ts";

export const cases = [...routing, ...reports, ...reviews];
