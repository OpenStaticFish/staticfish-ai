# Architecture

## Shared workflows

StaticFish AI will publish reusable `workflow_call` entry points. A consuming repository keeps a short caller workflow for its events, schedules, and permissions. It pins the shared workflow to a commit SHA and chooses its own provider profile and review policy. Project-specific Markdown prompt additions are read from a trusted revision.

The shared repository owns the pinned OpenCode CLI, default Markdown prompts, context collection, and output validation. A run records the workflow revision, prompt revision, CLI version, provider/model and reasoning settings, and relevant source SHAs. This makes the setup and inputs reproducible; model output can still vary.

| Task | Shared contract | Repository policy |
| --- | --- | --- |
| PR review | Review a pinned diff and validate the result before publishing against the reviewed SHA. | Advisory or gate, thresholds, evidence rules, and optional summary-only shadow runs. |
| Issue triage | Classify an issue and return a comment or skip. | Eligible issues, labels, and project-specific guidance. |
| Slash commands | Verify current maintainer access, collect bounded context, and validate any proposed edits. | Supported comment events, allowed paths, and whether edits are enabled. |
| Module audit | Inspect selected source paths and return a cited, deduplicated finding or skip. | Schedule, module rotation, and issue labels. |
| Translation maintenance | Validate missing-key additions or value-only corrections before publication. | Source locale, catalog paths, and placeholder conventions. |
| Proxy smoke | Request a known response through the configured provider. | Connection settings and model profile. |

## GitHub App

StaticFish AI will be an organization-owned GitHub App installed on selected repositories. It will give reviews, comments, issues, statuses, and automation PRs a consistent identity. Actions handles events and schedules, so the first release needs no webhook receiver.

Inference and publication run separately. Inference receives only the task context and model access it needs. The publisher validates the result and verifies the target revision before minting a short-lived installation token scoped to the repository and operation. Summary-only runs and proxy smoke do not need an App token.

## Optional integrations

- **Test writer:** The shared workflow can propose a patch restricted to configured test paths. A repository-owned job validates the patch, checks test discovery, and runs the relevant suite without access to the model proxy. Only a validated patch can be published.
- **Visual analysis:** The repository captures images and runs its deterministic comparison. The shared workflow can inspect a bounded artifact containing images and logs and return an advisory diagnosis.

## Rollout

1. Verify the reusable workflow and provider connection in a disposable test repository.
2. Pilot proxy smoke and advisory review. Compare reviews on the same revisions without posting duplicate comments or changing required statuses.
3. Migrate the remaining tasks individually. During an identity change, recognize both bot accounts when looking up review history and duplicate posts.
4. Migrate any required status only after confirming its name, expected source, exact-SHA behavior, and failure behavior. Roll back by restoring the previous workflow pin.
