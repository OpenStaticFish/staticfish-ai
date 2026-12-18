# Quickstart

Start in a test repository. You can exercise inference before installing a GitHub App or enabling publication.

## Ready-to-copy callers

1. Configure a protected `staticfish` [environment](configuration.md#network-access) on the default branch with proxy and [publishing credentials](github-app.md). For a private proxy, add `tailscale: true` and the authorized tag to each model caller.
2. Copy the desired [examples](../examples) into `.github/workflows/`. Review includes manual smoke, evidence, shadow and review. Conversations handles triage and slash commands. Automatic reviews and conversations **publish**; use `publish: false` during rollout. Translations default to preview.
3. Omit `model` to inherit the central model with any profile. Add `.github/staticfish/review.md` only for a complete custom template. Configure [locale patterns](configuration.md#one-policy-for-multiple-locales) or [merge verification](configuration.md#verify-a-merge-gate) as needed.

## Pilot in this repository

The **StaticFish AI pilot** workflow is manual and runs from `main`. `evidence` verifies GitHub context collection and the reusable workflow without proxy credentials. Supply a same-repository PR number and its exact head SHA. The `smoke` and `review` tasks join the private tailnet; configure `STATICFISH_PROXY_URL`, `STATICFISH_PROXY_KEY`, `STATICFISH_TS_CLIENT_ID`, and `STATICFISH_TS_AUDIENCE` in this repository first. Review is a dry run unless you explicitly select `publish` and configure the [GitHub App](github-app.md).

Model-backed tasks use the model set in this repository's `.github/staticfish-ai.json` on the default branch. Change its `model` value to update the default for the pilot and all callers using a revision that supports the shared default. Callers can optionally override it or select a built-in profile. The default uses the proxy's request settings.

Authorize this caller separately in Tailscale. Its trusted caller is `OpenStaticFish/staticfish-ai` on `refs/heads/main`; its reusable workflow is `.github/workflows/run.yml`. Reuse neither another repository's publishing token nor its repo-bound Tailscale identity.

Find the exact head SHA for the preview with `gh pr view PR_NUMBER --json headRefOid --jq .headRefOid`. Use the PR's head commit rather than GitHub's synthetic merge commit.

## 1. Run proxy smoke

Add an Actions secret called `STATICFISH_PROXY_URL` containing the HTTPS Responses proxy base URL ending in `/v1`, and `STATICFISH_PROXY_KEY` containing its API key. The shared default model must be available on your proxy. Optionally, override it on your default branch in `.github/staticfish-ai.json`:

```json
{
  "model": "YOUR_RESPONSES_MODEL"
}
```

Add the following as `.github/workflows/staticfish-smoke.yml` on the default branch.

```yaml
name: StaticFish AI smoke
on: workflow_dispatch
jobs:
  smoke:
    permissions:
      actions: read
      contents: read
      issues: read
      pull-requests: read
      id-token: write
    uses: OpenStaticFish/staticfish-ai/.github/workflows/run.yml@main
    with:
      task: smoke
    secrets:
      PROXY_BASE_URL: ${{ secrets.STATICFISH_PROXY_URL }}
      PROXY_KEY: ${{ secrets.STATICFISH_PROXY_KEY }}
```

Dispatch the workflow from Actions on the default branch. A successful run reports the selected provider and model in the job summary. For a private tailnet proxy, see [Network access](configuration.md#network-access).

## 2. Preview PR review

Make a second workflow using the same caller pattern and secrets. Use an open, non-draft, same-repository PR targeting the default branch.

```yaml
name: StaticFish AI review preview
on:
  workflow_dispatch:
    inputs:
      pr_number:
        type: number
        required: true
      head_sha:
        type: string
        required: true
jobs:
  review:
    permissions:
      actions: read
      contents: read
      issues: read
      pull-requests: read
      id-token: write
    uses: OpenStaticFish/staticfish-ai/.github/workflows/run.yml@main
    with:
      task: review
      pr-number: ${{ fromJSON(format('{0}', inputs.pr_number)) }}
      head-sha: ${{ inputs.head_sha }}
    secrets:
      PROXY_BASE_URL: ${{ secrets.STATICFISH_PROXY_URL }}
      PROXY_KEY: ${{ secrets.STATICFISH_PROXY_KEY }}
```

The result appears in the Actions summary. When you're happy with the preview, configure the [GitHub App](github-app.md) and pass `publish: true` to let it post.

For automatic reviews, add `pull_request_target` with the `opened`, `synchronize`, `reopened`, and `ready_for_review` types to the caller. Keep the manual PR arguments conditional or use a separate caller. The reusable workflow resolves the event's PR and validates its repository, base, and head. Do not add a checkout or execution of PR code to this event.
