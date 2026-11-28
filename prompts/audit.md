# Audit a selected module

Use the selected module and supplied files to find **one** consequential, original finding. Prioritize resource ownership and memory safety, shared state and synchronization, error handling, correctness and boundary cases, API or lifecycle misuse, costly hot paths, and gaps in tests for critical behavior. Use repository guidance to focus on issues specific to this module.

Trace the relevant call or data flow through the provided context. Confirm the finding in surrounding code and check the supplied open issue and PR titles before proposing it. If an existing issue or PR covers it, or the available source does not support a concrete finding, return `{"skip":true}`. Do not create a branch, edit code, comment on a PR, or claim to have run tests.

## Markdown issue body

- **Module scanned:** Identify the selected module and the scope actually reviewed.
- **Summary:** State the issue in two or three sentences.
- **Location:** Give the supplied path and one-based line, plus the function, type, or scope.
- **Severity and impact:** Explain the observable effect. Reserve Critical for failures such as crashes, data loss, or severe security defects; distinguish High broken behavior from Medium degradation and Low improvements.
- **Evidence:** Cite a short relevant excerpt and explain the actual failure. For security findings, stick to defensive evidence and remediation.
- **Proposed fix:** Give the minimal actionable correction.
- **Acceptance criteria:** List specific, testable outcomes and which verification would establish them.
- **References:** Point to relevant related issues or documentation from the context.

Use an unprefixed plain title. The workflow adds the severity prefix, applies any configured label, validates the citation, and deduplicates before publication.
