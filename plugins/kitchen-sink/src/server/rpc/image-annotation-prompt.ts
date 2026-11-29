import { instructionFiles } from "@bb-plugins/instructions";
import {
  imageAnnotationPromptInputSchema,
  imageAnnotationPromptOutputSchema,
  type ImageAnnotationPromptInput,
} from "../../shared/image-annotation.ts";

// Agent-facing text, editable in Agent Instructions → Plugin prompts.
const files = instructionFiles(import.meta.url);

export const imageAnnotationPromptContract = {
  experimental_description:
    "Describe an annotated image for the agent: its name, size and numbered pin comments.",
  input: imageAnnotationPromptInputSchema,
  output: imageAnnotationPromptOutputSchema,
};

/** The text the annotator puts above the user's own prompt in the composer. */
export function imageAnnotationPrompt({
  name,
  width,
  height,
  comments,
}: ImageAnnotationPromptInput): {
  text: string;
} {
  const intro = files.read("image-annotation", { name, width, height });
  if (comments.length === 0) return { text: intro };
  const list = comments
    .map(({ number, x, y, comment }) =>
      files.read("image-annotation-comment", {
        number,
        x,
        y,
        // One line per pin: the agent reads the list by number.
        comment: comment.trim().replace(/\s+/g, " ") || "(no comment)",
      }),
    )
    .join("\n");
  return { text: `${intro}\n\n${files.read("image-annotation-comments", { comments: list })}` };
}
