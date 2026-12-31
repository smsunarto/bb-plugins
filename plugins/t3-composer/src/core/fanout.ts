export interface FanoutModelTarget {
  providerId: string;
  model: string;
  reasoningLevel: string;
  /** Short display name for compact pills and batch notifications. */
  label: string;
}

export interface ModelPickerFanoutProps {
  targets: readonly FanoutModelTarget[];
  isSelected(providerId: string, model: string): boolean;
  toggleModel(target: FanoutModelTarget): void;
  clear(): void;
}
