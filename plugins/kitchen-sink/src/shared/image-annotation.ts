import { z } from "zod";

/** The most pins one annotated image lists for the agent. */
export const MAX_IMAGE_PINS = 99;

export const imageAnnotationPromptInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(200),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  comments: z
    .array(
      z.strictObject({
        number: z.number().int().positive(),
        x: z.number().int().nonnegative(),
        y: z.number().int().nonnegative(),
        comment: z.string().max(4000),
      }),
    )
    .max(MAX_IMAGE_PINS),
});
export type ImageAnnotationPromptInput = z.output<typeof imageAnnotationPromptInputSchema>;

export const imageAnnotationPromptOutputSchema = z.strictObject({ text: z.string() });
