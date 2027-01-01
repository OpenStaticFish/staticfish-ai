# Verified review reuse and protected squash

Use this example **in place of** the existing review and verification calls. Keep your existing tests, DCO, required human approvals, conversation resolution and branch rules. First exercise verification with squash disabled. Enable squash only after enforcing strict up-to-date protection and the verifier on the default branch. The App must have **no bypass**, including through a team or role. GitHub's merge API compares the head atomically; strict protection covers a base advance after the last read. Do not use this flow for branches requiring a merge queue.

## Setup

Merge these settings into the trusted default branch's `.github/staticfish-ai.json`:

```json
{
  "review_gate": { "min_confidence": 0, "block_at": "high" },
  "review_verdict_json": true
}
```

A completed critical or high finding blocks. Medium findings, confidence and the recommendation remain visible without triggering a retry. Incomplete reviews never approve. In reuse mode `ai-review` records completion, `staticfish-verdict` records the model decision, and **the required verifier** checks the authenticated decision and fresh CI. Keep independent CI checks required. If `review_required_workflows` is configured, list only independent `pull_request` workflow paths; including the verifier's own workflow or one waiting on it creates a cycle.

Reuse mode never writes `ai-merge-gate`. Keep any existing Actions producer and required source for that name during rollout. Confirm the new verifier independently blocks failures and require it before retiring an older gate through your normal rules review. Avoid running two model reviewers; use a single review caller. Never replace an existing required check with an unverified status.

Set repository variable `STATICFISH_BOT_ID` to the dedicated App bot's numeric **user** ID. Restrict use of its signing key to trusted jobs on the default branch. The App needs contents read, pull requests write and commit statuses write for review. Squash also needs contents write; its token requests only that permission. The caller's `GITHUB_TOKEN` reads Actions evidence. Restrict installation to intended repositories. Use the [protected environment credentials](github-app.md) `STATICFISH_APP_ID`, `STATICFISH_APP_PRIVATE_KEY`, `STATICFISH_PROXY_URL` and `CLI_PROXY_API_KEY`. Use isolated runners; inference receives no App token in reuse mode. Never execute PR code in the review or squash callers.

### 1. `.github/workflows/staticfish-review.yml`

```yaml
name: StaticFish review
on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review]
  workflow_dispatch:
    inputs:
      pr_number: { type: number, required: true }
      head_sha: { type: string, required: true }
jobs:
  review:
    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
    permissions:
      actions: read
      contents: read
      issues: read
      pull-requests: read
      id-token: write
    uses: OpenStaticFish/staticfish-ai/.github/workflows/run.yml@main
    with:
      task: review
      environment: staticfish
      publish: true
      reuse-review: true
      bot-id: ${{ fromJSON(vars.STATICFISH_BOT_ID) }}
      pr-number: ${{ inputs.pr_number || 0 }}
      head-sha: ${{ inputs.head_sha }}
      tailscale: true
      tailscale-tag: tag:opencode-ci
```

Omit the last two inputs for a directly reachable proxy. For environment `staticfish`, set `STATICFISH_TS_CLIENT_ID` and `STATICFISH_TS_AUDIENCE` for `pull_request_target`. Manual reviews use `STATICFISH_TS_DISPATCH_CLIENT_ID` and `STATICFISH_TS_DISPATCH_AUDIENCE`, each falling back to its usual value. Restrict each federated identity to the repository, matching `event_name`, `sub: repo:OWNER/REPO:environment:staticfish`, `workflow_ref: OWNER/REPO/.github/workflows/staticfish-review.yml@refs/heads/DEFAULT` and `job_workflow_ref: OpenStaticFish/staticfish-ai/.github/workflows/run.yml@refs/heads/main`. Confirm actual claims and audience before enabling enrollment. Neither verification nor squash requests OIDC.

#### Optional identity preflight

Before enabling enrollment, use the **same caller path, environment and runner** on the default branch. Keep its permissions and temporarily replace the review `with` block with:

```yaml
    with:
      task: review
      environment: staticfish
      oidc-diagnostic: true
      oidc-owner-id: '123'
      oidc-repository-id: '456'
      oidc-audience: urn:staticfish:probe:review
```

Substitute trusted numeric IDs. No secrets or PR parameters are needed; use an empty `workflow_dispatch:` trigger for this stage. Exercise both `workflow_dispatch` and `pull_request_target`. The existing `infer` job requests a GitHub OIDC token for the probe audience, compares claims in memory and reports only field names and PASS/FAIL. It checks the issuer, audience, immutable `repo:OWNER@123/REPO@456:environment:staticfish` subject, owner/repository IDs, event, default branch ref, caller path/ref, shared `run.yml@refs/heads/main` and environment. Optional `oidc-expected-sub` must match the derived immutable subject. Set `review-workflow` for a custom caller path. Omit `oidc-audience` to check the configured event audience after provisioning. Probe inputs never select the normal enrollment audience.

This diagnostic compares the runner response only; it grants no access and supplies no review evidence. It skips preparation, App tokens, enrollment, inference, artifacts and publication even if other inputs enable them. Keep required checks in force. Restore the normal caller after both probes pass.

For normal inference with a protected environment, `vars.STATICFISH_PROXY_URL` takes precedence. If it is absent, explicitly pass the trusted organization endpoint alongside `with`:

```yaml
    secrets:
      PROXY_BASE_URL: ${{ secrets.STATICFISH_PROXY_URL }}
```

The same HTTPS `/v1` endpoint checks apply. Never source this value from PR data.

#### Craftination protected proxy

For Craftination review set `craftination-review-proxy: true`, `task: review`, `profile: zigcraft` and `environment: staticfish`. **Omit all proxy mappings and never use `secrets: inherit`.** Provision `CRAFTINATION_REVIEW_PROXY_URL` and `CRAFTINATION_REVIEW_PROXY_KEY` only as secrets in that protected environment. Keep both names absent from repository and organization secrets. The runner cannot distinguish inherited secret provenance; enforce this scope and protect the caller workflow before enabling inference.

The dedicated path checks the repository and owner IDs, event, task, environment, nonblank key and a fixed SHA-256 digest of the exact UTF-8 endpoint before enrollment and again before inference. Do not append a newline or normalize the URL. There is no generic key or URL fallback. Endpoint changes require trusted review of a new digest. Diagnostic mode skips both secret-consuming steps.

### 2. Add this job to the existing `pull_request` workflow named `CI`

Run on opened, synchronize, reopened and ready_for_review. Keep the job parallel to tests. Require its observed GitHub Actions check name (normally `StaticFish / verify`) and retain all other required checks. The example targets same-repository, default-branch PRs by human authors; preserve your separate policy for forks and bots.

```yaml
  staticfish:
    name: StaticFish
    permissions:
      actions: read
      contents: read
      pull-requests: read
      statuses: read
    uses: OpenStaticFish/staticfish-ai/.github/workflows/verify.yml@main
    with:
      reuse-review: true
      bot-id: ${{ fromJSON(vars.STATICFISH_BOT_ID) }}
```

#### Craftination organization ruleset

Use `OpenStaticFish/staticfish-ai`, ref `refs/heads/main`, path [`.github/workflows/craftination-required-review.yml`](../.github/workflows/craftination-required-review.yml) as the required workflow source for Craftination's default branch (`dev`). Its display name is `Craftination required StaticFish review`. Select the workflow itself in the ruleset. Keep DCO, tests, strict protection and human review requirements independent. The wrapper skips unrelated repository IDs and delegates only to read-only `verify.yml@main` with `zigcraft`, bot user `362172316` and `.github/workflows/staticfish-review.yml`. It uses the event PR number and actual base/head, checks out only the shared workflow revision, and never starts inference.

Pilot in evaluate mode before enforcement. Confirm the target repository ID and PR payload reach the required workflow, the job runs rather than skips, and valid receipts pass while missing, blocking, edited or stale evidence fails. A green `staticfish-verdict` alone cannot approve. Confirm behavior on drafts, forks and bot PRs: verification rejects ineligible PRs or times out when there is no eligible publisher. This is a `pull_request` workflow only; it does not support merge queues. Check whether completion wakes the squash caller before relying on that event. A shared revision change requires matching new review evidence. Retain existing checks until the ruleset has been validated.

### 3. `.github/workflows/staticfish-squash.yml`

```yaml
name: Protected squash
on:
  workflow_run:
    workflows: [CI]
    types: [completed]
jobs:
  merge:
    permissions:
      actions: read
      contents: read
      pull-requests: read
      statuses: read
    uses: OpenStaticFish/staticfish-ai/.github/workflows/squash.yml@main
    with:
      environment: staticfish
      auto-squash: true
      bot-id: ${{ fromJSON(vars.STATICFISH_BOT_ID) }}
```

Match the CI display name exactly. Include other independent required PR workflow names if their later completions should wake squash. Never include the squash workflow itself. All three calls accept the same optional `review-workflow` (caller path), `config-path`, `profile` and `model`; set identical values. All new switches default off.

## Evidence and recovery

The existing concurrency group serializes review events per PR. Before inference, the publisher looks for the latest matching App `ai-review` receipt. It binds repository, PR, base branch and SHA, head, policy and prompt blobs, shared revision, profile and resolved model. The status also binds the exact report bytes and Actions attempt. Verification checks the App bot, report markers, trusted caller path/event, referenced reusable workflow revision, successful attempt and live PR. A rebuilt test merge has no role in this identity. Reports are append-only in this mode. A pending or incomplete repair has no receipt. A successful publishing workflow can carry a blocking verdict; verification enforces it. A missing or edited report behind a receipt fails closed. Investigate it before changing trusted inputs.

Verification waits up to an hour for a completed review and independent CI. After a base change, dispatch the review against the exact head on the current default branch and run CI on the new pair. A changed shared revision or model also needs matching fresh evidence. Re-running CI alone refreshes checks without invoking inference.

On a successful CI completion linked to one PR, squash validates the CI attempt, authenticated verdict, current head/base and protected, clean mergeability. It makes a normal head-guarded squash request even if native auto-merge is stalled. It rechecks after 10, 30 and 60 seconds for delayed checks or candidate regeneration. It never approves, disables protections, dismisses reviews or schedules itself. If approvals arrive later, rerun the squash job for that successful CI attempt or rerun CI. Missing PR associations, stale attempts and API failures fail closed. Disable `auto-squash` to stop automatic writes; retain verification and branch rules.
