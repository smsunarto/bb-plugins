import type { FanoutModelTarget } from "../../core/fanout";
import { Store } from "../store";

const NO_TARGETS: readonly FanoutModelTarget[] = [];

export interface FanoutChange {
  targets: readonly FanoutModelTarget[];
  /** The one model left when a change ended the fan-out, for the composer to select. */
  collapsedTo: FanoutModelTarget | null;
}

const isSame = (target: FanoutModelTarget, providerId: string, model: string) =>
  target.providerId === providerId && target.model === model;

/**
 * The models each draft's prompt goes to, by the draft's scope key. A draft has either two or
 * more, or none and its composer's one selection. They outlive the composer: the popup's draft
 * keeps its own through a close and a failed send.
 */
export class FanoutTargets extends Store {
  readonly #targets = new Map<string, readonly FanoutModelTarget[]>();

  /** The same array until it changes. */
  get(scopeKey: string): readonly FanoutModelTarget[] {
    return this.#targets.get(scopeKey) ?? NO_TARGETS;
  }

  set(scopeKey: string, next: readonly FanoutModelTarget[]): void {
    if (next.length < 2) return this.clear(scopeKey);
    this.#targets.set(scopeKey, next);
    this.changed();
  }

  clear(scopeKey: string): void {
    if (this.#targets.delete(scopeKey)) this.changed();
  }

  /** Adds or removes a model. The first one added joins `selected`, the composer's own. */
  toggle(
    scopeKey: string,
    selected: FanoutModelTarget | null,
    toggled: FanoutModelTarget,
  ): FanoutChange {
    const { providerId, model } = toggled;
    const current = this.get(scopeKey);
    if (current.some((target) => isSame(target, providerId, model)))
      return this.remove(scopeKey, providerId, model);
    const before = current.length ? current : selected ? [selected] : [];
    if (before.length === 0 || before.some((target) => isSame(target, providerId, model)))
      return { targets: NO_TARGETS, collapsedTo: null };
    this.set(scopeKey, [...before, toggled]);
    return { targets: this.get(scopeKey), collapsedTo: null };
  }

  remove(scopeKey: string, providerId: string, model: string): FanoutChange {
    const current = this.get(scopeKey);
    const remaining = current.filter((target) => !isSame(target, providerId, model));
    if (remaining.length === current.length) return { targets: current, collapsedTo: null };
    this.set(scopeKey, remaining);
    const targets = this.get(scopeKey);
    return { targets, collapsedTo: targets.length ? null : (remaining[0] ?? null) };
  }

  setEffort(scopeKey: string, providerId: string, model: string, reasoningLevel: string): void {
    const current = this.get(scopeKey);
    const next = current.map((target) =>
      isSame(target, providerId, model) && target.reasoningLevel !== reasoningLevel
        ? { ...target, reasoningLevel }
        : target,
    );
    if (next.some((target, index) => target !== current[index])) this.set(scopeKey, next);
  }
}
