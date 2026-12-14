import { createHash } from "node:crypto";
import { z } from "zod";
import { state, status } from "./data-contract.ts";

type State = z.infer<typeof state>;
type Status = z.infer<typeof status>;
function classify(s: State): Status | undefined {
  switch (s.type) {
    case "backlog":
    case "triage":
      return "backlog";
    case "unstarted":
      return "todo";
    case "started":
      return /\breview\b/i.test(s.name) ? "in_review" : "in_progress";
    case "completed":
      return "done";
    case "canceled":
    case "duplicate":
      return "canceled";
    default:
      return undefined;
  }
}

function parseOverrides(teamId: string, config: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(config.trim() || "{}");
  } catch {
    return null;
  }
  const teams = z.record(z.uuid(), z.unknown()).safeParse(raw);
  if (!teams.success) return null;
  const overrides = new Map<string, Status>();
  for (const [key, value] of Object.entries(teams.data)) {
    if (key.toLowerCase() !== teamId.toLowerCase()) continue;
    const entries = z.record(z.uuid(), status).safeParse(value);
    if (!entries.success) return null;
    for (const [stateId, mapped] of Object.entries(entries.data)) {
      const id = stateId.toLowerCase();
      if (overrides.has(id) && overrides.get(id) !== mapped) return null;
      overrides.set(id, mapped);
    }
  }
  return overrides;
}

export function stateMap(teamId: string, rows: State[], config: string) {
  const overrides = parseOverrides(teamId, config);
  if (!overrides) return null;
  const ids = new Set(rows.map((s) => s.id.toLowerCase()));
  if (ids.size !== rows.length || [...overrides.keys()].some((id) => !ids.has(id))) return null;
  const states = [];
  const destinations: Partial<Record<Status, string>> = {};
  for (const s of rows) {
    const id = s.id.toLowerCase();
    const mapped = overrides.get(id) ?? classify(s);
    if (!mapped) return null;
    states.push({ ...s, id, status: mapped });
  }
  // Position ties resolve by UUID, independent of Linear page order.
  states.sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));
  for (const { id, status } of states) {
    if (status === "in_review" && destinations.in_review) return null;
    destinations[status] ??= id;
  }
  if (status.options.some((k) => !destinations[k])) return null;
  const tuples = states
    .map((s) => [s.id, s.name, s.type, s.position])
    .sort(([a], [b]) => (String(a) < String(b) ? -1 : 1));
  const rules = ["v1", ...[...overrides].sort()];
  const mapRevision = createHash("sha256")
    .update(JSON.stringify([rules, tuples]))
    .digest("hex");
  return { states, destinations, mapRevision };
}
