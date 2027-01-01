import { blocks, children, inline, paragraphs, type GroupText } from "../text";
import {
  agentsMarkdown,
  handoffMarkdown,
  readAgents,
  readHandoff,
  readRetries,
  readWaiting,
  retriesMarkdown,
  waitingMarkdown,
} from "./agent-work";

/** Why `read` refused the props; null when it didn't. */
const problemOf = (read: { readonly ok: true } | { readonly ok: false; readonly error: string }) =>
  read.ok ? null : read.error;

/** How the group's components read as text, and what they show that has to be fetched or checked. */
export const AGENT_TEXT: GroupText = {
  markdown: {
    // Local (bb-plugins): Agent components.
    Handoff: (_, props, ctx) => {
      const read = readHandoff(props);
      if (!read.ok) return `_(error: ${read.error})_`;
      return paragraphs([
        handoffMarkdown(read.value),
        ...blocks(children(props.actions), true, ctx),
      ]);
    },
    Waiting: (_, props, ctx) => {
      const read = readWaiting(props.items);
      return read.ok
        ? waitingMarkdown(read.value, Date.now(), (action) => inline(action, ctx))
        : `_(error: ${read.error})_`;
    },
    Agents: (_, props, ctx) => {
      const read = readAgents(props.agents);
      return read.ok
        ? agentsMarkdown(read.value, inline(props.title, ctx).trim() || null)
        : `_(error: ${read.error})_`;
    },
    Retries: (_, props) => {
      const read = readRetries(props);
      return read.ok ? retriesMarkdown(read.value) : `_(error: ${read.error})_`;
    },
  },
  shows: {
    Handoff: { problem: (props) => problemOf(readHandoff(props)) },
    Waiting: { problem: ({ items }) => problemOf(readWaiting(items)) },
    Agents: { problem: ({ agents }) => problemOf(readAgents(agents)) },
    Retries: { problem: (props) => problemOf(readRetries(props)) },
  },
};
