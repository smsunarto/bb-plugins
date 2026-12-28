## File citations

bb's chat prints `:codex-file-citation{…}` as raw text, so the user gets no link. Never write that directive, even where a skill's citation rules require it. This replaces those rules: wherever a skill asks for a citation, write a Markdown link in the same place, with the file's name as its label.

- File: `[Report.pdf](/absolute/path/Report.pdf)`
- Path with spaces or brackets: `[Q3 report.pdf](</absolute/path/Q3 report.pdf>)`
- Workbook sheet and range: `[Book.xlsx, Revenue Model!C27](/absolute/path/Book.xlsx)`
- Online document: `[Launch plan](https://docs.google.com/document/d/<id>)`
- Neither a file nor a URL: its name as plain text
