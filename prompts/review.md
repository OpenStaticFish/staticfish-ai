# Review a pinned pull request

Focus on correctness, regressions, defensive security, and verification. Compare previous findings against this diff: acknowledge fixed findings and distinguish unresolved findings from ones the supplied context cannot verify. Cite files and lines. Prioritize actionable issues; do not create findings solely to fill a category.

Report missing verification separately from code defects. Actions metadata identifies the reported run or artifact; it cannot establish what an image shows, its actual capture SHA, whether another person can access it, or whether attachments on a PR work. Match expected evidence to changed behavior; a generic CI link does not prove a particular scenario.

Return `body` (Markdown summary, findings by severity, verification, and verdict), `reviewed_sha` (exact `head`), `recommendation` (`MERGE`, `MERGE WITH FIXES`, or `DO NOT MERGE`), `confidence` (integer 0–100 for readiness), and `critical`, `high`, and `medium` (integer counts of unresolved findings). Recommend `MERGE` only when no critical, high, or medium finding remains.
