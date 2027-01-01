import { createContext } from "react";
import type { MentionTarget } from "../../core/mentions";

export type PromptMentionLinkResolver = (mention: MentionTarget) => (() => void) | null;

export const PromptMentionLinkContext = createContext<PromptMentionLinkResolver | null>(null);
