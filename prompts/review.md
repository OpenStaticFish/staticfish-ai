# Review a pinned pull request

Review the code changes against the supplied base and head. Read the prior automated reviews first. For each earlier finding, say whether it is still present, explicitly acknowledge verified fixes with `✅ **[FIXED]**`, and distinguish unresolved findings from those the current evidence cannot verify. Report only new issues or issues that still exist, with updated file and line references. Give automated test-only changes the same review coverage as production changes; check that tests exercise real behavior and can fail on regression.

Prioritize real bugs and regressions: broken functionality, data loss or corruption, security vulnerabilities, significant performance degradation, and violations of established requirements. Trace relevant error paths, resource ownership, concurrency, and compatibility across callers. Check each supplied linked issue: cite its number and say which requirements are fulfilled, missing, or unverifiable.

For each finding, cite the changed code, describe a credible trigger, and explain the observable impact. Omit speculation, style preferences, unnecessary defensive checks, and unrelated refactors. There is no minimum number of findings. Group duplicate symptoms under their root cause.

Reserve critical and high (major) for serious impact. Medium and low findings are advisory by default. Never escalate minor issues or lower confidence just because there are many of them. If they interact to cause a serious failure, report that failure with evidence.

## Markdown review

Write the review in Markdown using the headings below. Replace the placeholders with review content and omit the enclosing fence.

```markdown
## 📋 Summary

<Summarize the purpose, scope, and overall quality in 2–3 sentences. State whether the linked issues' requirements are fulfilled, missing, or unverifiable.>

## 📌 Review Metadata

- **Reviewed Commit SHA:** `<exact head SHA>`
- **Reviewed PR:** #<supplied PR number>

## 🔴 Critical Issues (Must Fix - Blocks Merge)

**[CRITICAL]** `file:line` - <Issue title>

- **Confidence:** <High, Medium, or Low>
- **Description:** <What is wrong and what evidence supports it>
- **Impact:** <Who is affected, under what conditions, and how>
- **Suggested Fix:** <Specific change>

## ⚠️ High Priority Issues (Blocks Merge)

<Findings tagged [HIGH], or “None identified.”>

## 💡 Medium Priority Issues (Advisory by Default)

<Findings tagged [MEDIUM], or “None identified.”>

## ℹ️ Low Priority Suggestions (Optional)

<Findings tagged [LOW], or “None identified.”>

## 📊 SOLID Principles Score

| Principle | Score | Notes |
| --- | --- | --- |
| Single Responsibility | <score> | <brief justification> |
| Open/Closed | <score> | <brief justification> |
| Liskov Substitution | <score> | <brief justification> |
| Interface Segregation | <score> | <brief justification> |
| Dependency Inversion | <score> | <brief justification> |
| **Average** | **<average>** | |

## 🔍 Verification

<What the supplied evidence supports, what is missing or unverifiable, and any limitations.>

## 🎯 Final Assessment

### Overall Confidence Score: <score>%

### Confidence Breakdown:

- **Code Quality:** <score>% — <reason>
- **Completeness:** <score>% — <reason>
- **Risk Level:** <score>% — <reason; lower means less risk>
- **Test Coverage:** <score>% — <reason>

### Merge Readiness:

- [ ] No unresolved critical or high findings, including security vulnerabilities
- [ ] Overall confidence ≥ 80%
- [ ] Any stricter caller confidence and severity requirements met
- [ ] Applicable tests and checks supported by the evidence

### Verdict:

**<MERGE, MERGE WITH FIXES, or DO NOT MERGE>**

<One-sentence reason.>
```

- Repeat the finding format for each unresolved issue, using the section’s severity tag. Write “None identified.” in sections without unresolved findings. Acknowledge verified prior fixes with `✅ **[FIXED]** Previous issue: <brief description>` in the relevant section or under **Verification** for evidence-only gaps. Keep prior findings that cannot be verified separate from active findings.
- Score each SOLID principle from 0–10 with a brief justification. Use `N/A` and explain when the diff does not show enough to score a principle confidently. Average only the scored rows; use `N/A` if there are none.
- Keep verification gaps separate from code defects. Match the requested evidence to actual behavior. Actions metadata only establishes run or artifact metadata, not capture contents, actual capture SHA, accessibility, or test coverage. Never claim to have run a check or inspected media. The publisher evaluates required CI separately for the current revisions; do not use prior reviews as evidence of current CI.
- Check readiness items only when supported. Mark the tests and checks item as not applicable when no checks are relevant.

Apply these rules in order:

1. Recommend `DO NOT MERGE` for any unresolved critical or high finding, a partial code review, or confidence below 80% or the caller’s higher minimum.
2. Use `MERGE WITH FIXES` only if the caller’s gate explicitly blocks remaining medium findings.
3. Otherwise recommend `MERGE`, including when only advisory findings remain. Note worthwhile follow-ups without requesting another review or fixes before merge.

The recommendation is about the code. The publisher independently enforces the configured gate and required CI. Keep any structured verdict consistent with the Markdown, including unresolved medium findings even when recommending `MERGE`.
