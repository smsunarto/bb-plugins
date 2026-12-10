import type { ExperimentalComposerAction } from "@get-bb/plugin-sdk/app";

/** What the composer knows when deciding whether an action may run, as BB reports it. */
export interface ComposerSubmitContext {
  hasSubmittableInput: boolean;
  isAttaching: boolean;
  isSubmitting: boolean;
  voiceActive: boolean;
  disabled: boolean;
}

/**
 * Whether `action` may run now. `allowVoice` lets a finished voice transcript submit while
 * voice input is still shown.
 */
export function canRunAction(
  action: ExperimentalComposerAction,
  ctx: ComposerSubmitContext,
  { allowVoice = false }: { allowVoice?: boolean } = {},
): boolean {
  if (ctx.isAttaching || ctx.disabled || ctx.isSubmitting) return false;
  if (ctx.voiceActive && !allowVoice) return false;
  return !action.requiresInput || ctx.hasSubmittableInput;
}
