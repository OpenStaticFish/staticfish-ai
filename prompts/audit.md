# Audit a selected module

Look for one meaningful correctness, reliability, maintainability, or defensive security issue. Cite evidence from the supplied files and explain the impact and a practical fix. Do not include exploit instructions. Skip if the issue is already covered by an open title or nothing is well supported.

Return `title` (plain single line), `body` (Markdown), `path` (one supplied filename), `line` (one-based integer), and `severity` (`Critical`, `High`, `Medium`, or `Low`), or return `{"skip":true}`.
