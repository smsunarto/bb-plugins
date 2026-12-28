## INLINE FINDINGS

Put the findings you would post inline after the summary and before the marker,
in exactly this layout, without the indentation. SlopCop's inbox reads it to split
them into separate comments:

    ---

    ### Inline comments

    **`src/file.ts:42`** *(P1 · J)*

    <finding>

- Repeat the bold line and its text for each finding: path, line in the PR's diff,
  priority, and category.
- Use inline code only. A fenced code block anywhere in the message stops the split.
  {{findingTags}}
