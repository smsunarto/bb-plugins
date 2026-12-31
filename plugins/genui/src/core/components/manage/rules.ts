import type { GroupRules } from "../rules";
import { decisionQuestion } from "./questions";

export const MANAGE_RULES: GroupRules = {
  Decision: { recast: decisionQuestion },
};
