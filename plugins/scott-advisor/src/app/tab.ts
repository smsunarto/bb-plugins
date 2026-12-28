/** The side-panel tab that shows a thread's advisor. It always shows the current one. */
export const ADVISOR_TAB = {
  id: "advisor",
  context: { kind: "thread" },
  availability: "action",
} as const;

/** The plugin's own icon, by the name its manifest registers. */
export const ADVISOR_ICON = "scott-advisor/advisor";
