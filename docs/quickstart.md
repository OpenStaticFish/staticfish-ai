# Quickstart

Start in a test repository. You can exercise inference before installing a GitHub App or enabling publication.

## 1. Run proxy smoke

Add an Actions secret called `STATICFISH_PROXY_URL` containing the HTTPS Responses proxy base URL ending in `/v1`, and `STATICFISH_PROXY_KEY` containing its API key. Add the following as `.github/workflows/staticfish-smoke.yml` on the default branch. Replace `FULL_COMMIT_SHA` with the reviewed commit from [StaticFish AI](https://github.com/OpenStaticFish/staticfish-ai/commits/main).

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
    uses: OpenStaticFish/staticfish-ai/.github/workflows/run.yml@FULL_COMMIT_SHA
    with:
      task: smoke
      profile: custom
      model: YOUR_RESPONSES_MODEL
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
    uses: OpenStaticFish/staticfish-ai/.github/workflows/run.yml@FULL_COMMIT_SHA
    with:
      task: review
      profile: custom
      model: YOUR_RESPONSES_MODEL
      pr-number: ${{ inputs.pr_number }}
      head-sha: ${{ inputs.head_sha }}
    secrets:
      PROXY_BASE_URL: ${{ secrets.STATICFISH_PROXY_URL }}
      PROXY_KEY: ${{ secrets.STATICFISH_PROXY_KEY }}
```

The result appears in the Actions summary. When you're happy with the preview, configure the [GitHub App](github-app.md) and pass `publish: true` to let it post.

For automatic reviews, add `pull_request_target` with the `opened`, `synchronize`, `reopened`, and `ready_for_review` types to the caller. Keep the manual PR arguments conditional or use a separate caller. The reusable workflow resolves the event's PR and validates its repository, base, and head. Do not add a checkout or execution of PR code to this event.
