// Mirror the fields Inbox reads from Captain's asks, crew and shipReview RPCs.
// Keep these in sync with Captain's queue and ship contracts.
type ShipPreview = {
  head: string;
  targetBranch: string;
  pr: { number: number; title: string; url: string } | null;
  checks: {
    status: "passed" | "pending" | "failed" | "none" | "unavailable";
    passed: number;
    pending: number;
    failed: number;
  };
  checksStale: boolean;
  headMoved: { currentHead: string } | null;
  unavailableReason: string | null;
};

export type ShipReviewResult = {
  summary: ShipPreview | null;
  unavailableReason: string | null;
};

export type TaskSession = { task: string; issueId?: string };

export type AskItem = {
  kind: "ask";
  key: string;
  id: string;
  askKind: "decision" | "ship" | "access" | "improve" | "plan";
  text: string;
  detail: string;
  options: string[];
  optionDetails?: (string | null)[];
  task: string | null;
  issueId?: string;
  since: number;
  answer: string | null;
  head?: string | null;
  ship?: ShipPreview | null;
  // Inbox only checks presence. The Captain banner owns both flows.
  browser?: { sessionId: string } | null;
  steps?: unknown[];
};
