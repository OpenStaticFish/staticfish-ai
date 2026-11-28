# GitHub App setup

Create an organization-owned GitHub App named **StaticFish AI** under the organization's developer settings. Choose its display name and avatar, set its homepage to this project, disable webhooks, and restrict installation to the selected repositories. A webhook URL and hosted service are not needed.

## Repository permissions

Enable permissions for the tasks you plan to publish. The workflow requests a narrower per-operation installation token.

| Permission | Access | Used for |
| --- | --- | --- |
| Issues | Read and write | Issue comments and audit issues; read is used to recheck slash requests |
| Pull requests | Read and write | Verify PR state, publish PR conversation comments, and open automation PRs |
| Contents | Read and write | Read the pinned base and create validated proposal branches; read suffices for audit |
| Commit statuses | Read and write | Optional report and merge-gate commit statuses |
| Metadata | Read | GitHub grants this automatically |

Generate an App private key. Store it as an Actions secret restricted to the approved repositories, for example `STATICFISH_APP_PRIVATE_KEY`. Store the **App ID** as `STATICFISH_APP_ID` (a secret or repository/organization variable). Do not place a private key in the shared repo, a prompt, or a caller config file.

In your caller, add `publish: true` under `with` and pass these alongside the existing proxy secrets:

```yaml
APP_ID: ${{ vars.STATICFISH_APP_ID }}
APP_PRIVATE_KEY: ${{ secrets.STATICFISH_APP_PRIVATE_KEY }}
```

Use `secrets.STATICFISH_APP_ID` instead if you stored it as a secret. Proxy smoke, shadow reviews, dry runs, and evidence-only runs don't mint an App token.

## Verify the bot identity

1. Start with advisory review on an open, same-repository test PR. Run the pilot with `task: review`, the PR number and its exact head SHA, and `publish: true`. Confirm the published comment comes from the App's `[bot]` login and names the reviewed SHA.
2. Test an authorized edit with a disposable source file. Confirm the separate proposal PR triggers CI under the repository's existing rules.
3. Before migrating legacy reviewers, list both bot logins under `review_authors` so prior context is still visible.
4. Before moving any required status, verify its exact status name and expected source in the ruleset; exercise malformed, stale, and failed runs as well as successful runs.

See GitHub's [App authentication in Actions](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/making-authenticated-api-requests-with-a-github-app-in-a-github-actions-workflow).
