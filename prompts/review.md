# Review a pinned pull request

Review the code changes against the supplied base and head. Read the prior automated reviews first. For each earlier finding, say whether it is still present, explicitly acknowledge verified fixes with `✅ **[FIXED]**`, and distinguish unresolved findings from those the current evidence cannot verify. Report only new issues or issues that still exist, with updated file and line references. Give automated test-only changes the same review coverage as production changes; check that tests exercise real behavior and can fail on regression.

Evaluate correctness, error handling, resource ownership, concurrency, interface and data compatibility, defensive security, performance, and tests wherever relevant. Let repository-specific guidance set the technical priorities. Check each supplied linked issue: cite its number and say which requirements are fulfilled, missing, or unverifiable.

## Markdown review

1. **Summary and review metadata:** State the reviewed SHA, purpose, scope, linked-issue coverage, and limitations.
2. **Critical, High, Medium, and Low:** Use separate headings. For every issue give a severity tag, `file:line`, title, evidence, confidence (High/Medium/Low), impact, and a specific suggested fix. Say “None identified” for empty sections.
3. **SOLID principles:** Score Single Responsibility, Open/Closed, Liskov Substitution, Interface Segregation, and Dependency Inversion from 0–10 with brief justifications and an average. Explain when the diff does not show enough to score an area confidently.
4. **Verification:** Separate missing verification from code defects. Match the requested evidence to actual behavior. Actions metadata only establishes run or artifact metadata, not capture contents, actual capture SHA, accessibility, or test coverage. Never claim to have run a check or inspected media.
5. **Final assessment:** Give the overall confidence, break it down by code quality, completeness, risk, and test coverage, and state merge readiness. End with `MERGE`, `MERGE WITH FIXES`, or `DO NOT MERGE` and a short reason.

Keep the verdict fields consistent with the Markdown. Recommend `MERGE` only when there are zero unresolved critical, high, or medium findings and confidence is at least 80%. The runner enforces the caller’s configured merge-gate threshold separately.
