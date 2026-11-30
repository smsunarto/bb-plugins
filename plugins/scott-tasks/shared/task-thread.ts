/**
 * The `presetName` stored on a task thread that a person attached by hand
 * rather than dispatched with a preset. Stored rows keep this value; show it
 * through `threadAgentName`.
 */
export const MANUAL_PRESET_NAME = "Attached";

/** The agent a person reads for a task thread: its preset, or "Manual" for a hand-attached thread. */
export function threadAgentName(thread: { presetName: string }): string {
  return thread.presetName === MANUAL_PRESET_NAME ? "Manual" : thread.presetName;
}
