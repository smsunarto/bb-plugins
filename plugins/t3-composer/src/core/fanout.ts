export interface FanoutModelTarget {
  providerId: string;
  model: string;
  reasoningLevel: string;
  /** Short display name for compact pills and batch notifications. */
  label: string;
}

/** One string per provider and model, for sets and maps. */
export function fanoutTargetKey(providerId: string, model: string): string {
  return `${providerId}\u0000${model}`;
}

export interface ModelPickerFanoutProps {
  targets: readonly FanoutModelTarget[];
  isSelected(providerId: string, model: string): boolean;
  toggleModel(target: FanoutModelTarget): void;
  clear(): void;
}
