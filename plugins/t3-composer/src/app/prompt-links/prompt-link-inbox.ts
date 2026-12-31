import type { ParsedPromptLink } from "../../core/prompt-link-url";
import { Store } from "../store";

export interface PromptLinkNotice {
  id: string;
  variant: "warning" | "default" | "success";
  title: string;
  messages: readonly string[];
  autoDismissMs?: number;
}

/** Links and notices wait here until the prompt-link UI has loaded and takes them, each once. */
export class PromptLinkInbox extends Store {
  #links: readonly ParsedPromptLink[] = [];
  #notice: PromptLinkNotice | null = null;

  get hasNews(): boolean {
    return this.#links.length > 0 || this.#notice !== null;
  }

  addLink(link: ParsedPromptLink): void {
    this.#links = [...this.#links, link];
    this.changed();
  }

  /** A newer notice takes the place of one nobody has shown yet. */
  addNotice(notice: PromptLinkNotice): void {
    this.#notice = notice;
    this.changed();
  }

  takeLinks(): readonly ParsedPromptLink[] {
    const links = this.#links;
    this.#links = [];
    return links;
  }

  takeNotice(): PromptLinkNotice | null {
    const notice = this.#notice;
    this.#notice = null;
    return notice;
  }
}
