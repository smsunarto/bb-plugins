import type { ComposerSelection } from "@get-bb/plugin-sdk/app";

const key = "t3-composer:popup-model";

export function rememberModel({ providerId, model }: ComposerSelection) {
  if (!providerId || !model) return;
  try {
    localStorage.setItem(key, JSON.stringify([providerId, model]));
  } catch {
    // Storage can be disabled.
  }
}

export function popupModel(): ComposerSelection {
  try {
    const pair: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      Array.isArray(pair) &&
      pair.length === 2 &&
      pair.every((value) => typeof value === "string" && value.trim())
    ) {
      return { providerId: pair[0], model: pair[1] };
    }
  } catch {
    // Fall back to bb's project defaults.
  }
  return {};
}
