# Architecture

## Shared workflows

StaticFish AI exposes one reusable `workflow_call` entry point. A consuming repository keeps a short caller workflow for its events, schedules, and permissions. It pins the shared workflow to a commit SHA and chooses its own provider profile and review policy. Project-specific Markdown additions and full task-prompt overrides are read from a trusted revision. The workflow's response contract stays separate.

The shared repository owns the pinned Bun runtime and OpenCode CLI, default Markdown prompts, context collection, and output validation. The TypeScript runner separates preparation, inference, validation, and publishing. Jobs install dependencies from the frozen Bun lockfile before any task-specific credentials are passed to a script. A run records the workflow revision, prompt revision, CLI version, provider/model and reasoning settings, and relevant source SHAs. The shared default model is read from the shared repository's default branch at run time rather than the pinned workflow revision; the selected model is recorded in the prepared request. Model output can still vary.

| Task | Shared contract | Repository policy |
| --- | --- | --- |
| PR review | Review a pinned diff and validate the result before publishing against the reviewed SHA. | Advisory or gate, thresholds, evidence rules, and optional summary-only shadow runs. |
| Issue triage | Classify an issue and return a comment or skip. | Eligible issues, labels, and project-specific guidance. |
| Slash commands | Verify current maintainer access, collect bounded context, and validate any proposed edits. | Supported comment events, allowed paths, and whether edits are enabled. |
| Module audit | Inspect selected source paths and return a cited, deduplicated finding or skip. | Schedule, module rotation, and issue labels. |
| Translation maintenance | Validate missing-key additions or value-only corrections before publication. | Source locale, catalog paths, and placeholder conventions. |
| Proxy smoke | Request a known response through the configured provider. | Connection settings and model profile. |

## GitHub App

The workflow can publish as an organization-owned GitHub App installed on selected repositories. It gives reviews, comments, issues, statuses, and automation PRs a consistent identity. Actions handles events and schedules, so no webhook receiver is needed.

Inference and publication run separately. Inference receives only the task context and model access it needs. The publisher validates the result and verifies the target revision before minting a short-lived installation token scoped to the repository and operation. Summary-only runs and proxy smoke do not need an App token.

1. **Prepare:** Fetch tracked blobs or a pinned diff through the GitHub API. Choose the prompt and repository policy from the trusted default branch. Never check out PR code or run repository-provided scripts.
2. **Infer:** For a publishing review, look for a matching result in a comment attributed to the publishing GitHub App. Otherwise run OpenCode in an empty project with all tools denied and a minimal environment. The Actions log shows batch and consolidation progress, elapsed time, and the phase of a model timeout. GitHub Actions artifacts carry prepared context and, when publishing is enabled, the validated response between jobs. Artifacts expire after one day; people with repository Actions access can download them.
3. **Publish:** Validate the result again, recheck repository state, refresh CI evidence for reviews, and use a scoped GitHub App token. Proposals go to separate branches; a conditional GitHub commit prevents silently overwriting a concurrent push. Publication comments carry markers so retries can update a prior comment.

## Current limitations

- Reviews use the pinned diff. If the compare API cannot supply it, preparation fetches the pinned commits into a bare repository and computes the diff there. Large diffs are split across model calls and consolidated into one verdict; interactions spanning batches may be harder to verify. Reviews have batch, invocation and input-byte ceilings; reaching a ceiling produces an incomplete result rather than a partial approval. A compatible verified baseline permits an incremental review of changed patch sections, retaining the previous report; this is always incomplete and non-approving because fixes and cross-section interactions are not revalidated. Without an exact or compatible baseline, inference requires an explicit manual full-review request. Evidence-only runs report metadata for same-repository Actions run and artifact links, not capture/job matching or media verification.
- Slash commands listen to issue comments and PR conversation comments. Inline diff comments use a PR merge-ref event; support would need a separate trusted event handoff.
- Translation inputs are bounded JSON source/target file pairs, split into key-path batches. Individual files, catalog artifacts, model requests, and workflow runtime still have limits. Combined multi-locale files (for example, a widget catalog that stores every locale in one JSON file) need an adapter.
- For a published, configured gate, the inference job writes pending `ai-review` and `ai-merge-gate` statuses after preparation and before inference, and handled inference failures publish incomplete failure statuses. A cancellation leaves the statuses pending. Preparation failure, inability to mint the App token, or a run that never starts can still leave an older status on the same head, including after a base-only update. Commit statuses alone cannot prove the base; treat them as advisory unless repository rules independently check the current base and run.

## Optional integrations

- **Test writer:** The shared workflow can propose a patch restricted to configured test paths. A repository-owned job validates the patch, checks test discovery, and runs the relevant suite without access to the model proxy. Only a validated patch can be published.
- **Visual analysis:** The repository captures images and runs its deterministic comparison. The shared workflow can inspect a bounded artifact containing images and logs and return an advisory diagnosis.

## Rollout

1. Verify the reusable workflow and provider connection in a disposable test repository.
2. Pilot proxy smoke and advisory review. Compare reviews on the same revisions without posting duplicate comments or changing required statuses.
3. Before updating a consuming workflow pin, exercise both an automatic `pull_request_target` review and a manual `workflow_dispatch` review. Publish a baseline, sync the PR with its base without changing its reviewable inputs, and verify reuse and a fresh verdict. Change the diff and confirm inference runs again. If the caller requires CI, confirm missing or failing evidence blocks the status.
4. Migrate any required status only after confirming its name, expected source, exact-SHA behavior, and failure behavior. Roll back by restoring the previous workflow pin.
