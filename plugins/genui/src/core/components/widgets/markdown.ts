import { isFiniteNumber as finite, listOf as list } from "../../kit/fields";
import type { Value } from "../../language/types";
import {
  fence,
  fields,
  inline,
  labelled,
  paragraphs,
  type GroupText,
  type MarkdownContext,
} from "../text";
import { resolveAnswer } from "./widget-logic";

/** `m:ss`, or `h:mm:ss` from an hour. */
function clock(seconds: number): string {
  const whole = Math.round(seconds);
  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(whole % 60)}`
    : `${minutes}:${pad(whole % 60)}`;
}

function quizMarkdown(questions: Value | undefined, ctx: MarkdownContext): string {
  return paragraphs(
    list(questions).map((item, index) => {
      const question = fields(item, "q");
      const marker = `${index + 1}. `;
      const indent = " ".repeat(marker.length);
      const options = list(question.options);
      const optionTexts = options.map((option) => inline(option, ctx));
      const answerIndex =
        typeof question.answer === "number" ? resolveAnswer(question.answer, optionTexts) : null;
      const correct =
        answerIndex === null
          ? ""
          : `${String.fromCharCode(65 + answerIndex)}. ${optionTexts[answerIndex]}`;
      const why = inline(question.why, ctx);
      const verdict = [correct, why].filter((part) => part !== "").join(" — ");
      return [
        `${marker}${inline(question.q ?? question.question, ctx)}`,
        ...optionTexts.map((option, at) => `${indent}- ${String.fromCharCode(65 + at)}. ${option}`),
        ...(verdict === "" ? [] : ["", `${indent}**Answer:** ${verdict}`]),
      ].join("\n");
    }),
  );
}

/** How the group's components read as text. */
export const WIDGETS_TEXT: GroupText = {
  markdown: {
    Timer: (_, props, ctx) => {
      const seconds = props.seconds;
      return `⏱ ${labelled(inline(props.label, ctx), finite(seconds) && seconds > 0 ? `${clock(seconds)} countdown` : "stopwatch")}`;
    },
    Quiz: (_, props, ctx) => quizMarkdown(props.questions, ctx),
    Flashcards: (_, props, ctx) =>
      list(props.cards)
        .map((item) => {
          const card = fields(item, "front");
          const back = inline(card.back, ctx);
          return `- ${inline(card.front, ctx)}${back === "" ? "" : ` → ${back}`}`;
        })
        .join("\n"),
    Walkthrough: (_, props, ctx) =>
      paragraphs(
        list(props.steps).map((item, index) => {
          const step = fields(item, "body");
          const title = inline(step.title, ctx).trim();
          const code = inline(step.code, ctx);
          return paragraphs([
            `**${index + 1}.${title === "" ? "" : ` ${title}`}**`,
            inline(step.body, ctx).trim(),
            code.trim() === "" ? "" : fence(code, inline(step.language, ctx).trim()),
          ]);
        }),
      ),
  },
};
