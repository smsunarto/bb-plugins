import { z } from "zod";

export const worktreeRequest = z
  .object({
    work: z.enum(["independent", "dependent"]),
    base: z.string().trim().min(1).max(1024).optional(),
  })
  .strict();

/** A bare parent name could resolve to origin instead of the local branch. */
export function selectWorktreeBase(
  request: z.infer<typeof worktreeRequest>,
  checkout: {
    checkedOut: string | null;
    target: { ref: string } | null;
  },
) {
  if (request.base) return { kind: "named", name: request.base } as const;
  if (request.work === "dependent") {
    if (!checkout.checkedOut) throw new Error("Detached HEAD. Specify a base ref.");
    return { kind: "named", name: "refs/heads/" + checkout.checkedOut } as const;
  }
  // A named remote bypasses bb's warm pool. The ref is for plain Git.
  return { kind: "default", ref: checkout.target?.ref ?? null } as const;
}
