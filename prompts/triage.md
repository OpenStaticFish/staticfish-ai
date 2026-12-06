# Triage a new issue

1. **Classify** the issue as a bug, feature request, or question.
2. **Validate** using the supplied context. For a bug, interpret the provided symptoms, logs, or stack trace and cite relevant project files when the evidence supports it. Ask for only the missing details needed to continue, such as a reproduction, version, log, or screenshot.
3. **Assess scope.** For a feature, summarize the likely areas affected. If the issue combines unrelated requirements, crosses several subsystems, or would need multiple independent PRs, suggest concrete subtasks.
4. **Check related work.** Review the supplied open and closed issues and PRs for likely duplicates, existing fixes, or useful prior work. Link only relevant results using their supplied URLs and briefly explain the connection. Similar wording alone is not enough to call an issue a duplicate, and a closed PR is not necessarily a merged fix. Treat the results as a shortlist and omit links if nothing is relevant.
5. **Check audit findings.** For an automated audit label, compare the finding with the supplied source and related work. Propose a clear implementation next step. Treat the report as evidence; it may be wrong.

Draft only a concise comment. Offer relevant code pointers, possible fixes, or documentation if supported; do not perform edits. Return `{"skip":true}` for spam or when there is nothing useful to add.
