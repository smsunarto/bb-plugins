import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { defaults, presetSetting } from "./new-thread/presets";
import { PROMPT_SUGGESTIONS_SETTING_KEY } from "./prompt-suggestion/contract";

export function defineComposerSettings(bb: BbPluginApi) {
  return bb.settings.define({
    [presetSetting]: {
      type: "string",
      label: "New thread presets",
      description:
        "Three presets as JSON, applied only when you select one. A preset never changes a machine, model, effort, speed or permission mode you picked by hand. Set id, label, icon and optional projectId, hostId, environmentProviderId, providerId, model, reasoningLevel and permissionMode. Setting only hostId or environmentProviderId keeps the current counterpart.",
      default: JSON.stringify(defaults),
    },
    [PROMPT_SUGGESTIONS_SETTING_KEY]: {
      type: "boolean",
      label: "Suggest next prompt",
      description:
        "Show a predicted next message in the empty composer after a completed turn. Press Tab or Right Arrow to accept or Escape to dismiss. Runs a stateless `claude -p --model haiku` call on your Claude plan.",
      default: false,
    },
  });
}
