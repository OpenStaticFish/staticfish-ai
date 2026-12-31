# Configuration

## Workflow tasks

| `task` | Caller trigger | Output when `publish: true` |
| --- | --- | --- |
| `review` | `pull_request_target` or `workflow_dispatch` | PR conversation comment; optional `ai-review` and `ai-merge-gate` statuses |
| `shadow` | `workflow_dispatch` | Actions summary only |
| `evidence` | `workflow_dispatch` | Actions run/artifact metadata in the summary; no model, proxy, or App required |
| `triage` | `issues`, type `opened` | Optional catalog labels and issue comment |
| `slash` | `issue_comment`, type `created` | Issue/PR conversation reply, or a separate one-file edit PR |
| `audit` | `schedule` or `workflow_dispatch` | At most one cited, deduplicated issue |
| `i18n-missing` | `workflow_dispatch` | PR adding missing JSON catalog strings |
| `i18n-quality` | `workflow_dispatch` | PR correcting existing JSON catalog strings |
| `smoke` | `workflow_dispatch` | Exact-response connectivity check in the Actions summary |

Pass `task` on each call. `publish` defaults to `false`. `config-path` defaults to `.github/staticfish-ai.json`. Manual PR tasks require `pr-number` and the exact `head-sha`. All tasks start from the caller's default branch. For review and evidence, set `review-all-base-branches: true` to accept same-repository PRs targeting other branches. Use each task once per caller workflow run so artifact names are distinct.

## Runner selection

Set runner labels under the caller's `with:`. Each input accepts one label and defaults independently to `ubuntu-24.04`.

- `run.yml`: Use `prepare-runner` for preparation, `runner` for inference, and `publish-runner` for publishing.
- `verify.yml`: Use `runner` for the read-only verification job. For example, add `runner: celesto-small` alongside `bot-id` in the [verification caller](../examples/staticfish-verify.yml).

Choose trusted, isolated Linux runners with Bash. Each job checks for GitHub CLI (`gh`), Git and `unzip` before setting up Bun. Preinstall them or provide `apt-get` with root access or passwordless `sudo` to install missing packages. Inference with `tailscale: true` also requires passwordless `sudo`.

## Model and provider settings

Change `model` in [the shared configuration](../.github/staticfish-ai.json) to switch every current caller, including callers with named profiles. The workflow reads it from StaticFish AI's default branch at run time. A caller can override it with `model` in its repository config or the workflow input. Precedence: **workflow input → caller config → shared config**. The model must be available on the caller's proxy.

Profiles only select connection and request settings. Callers pinned to older workflows must update their reference to inherit this behavior.

| `profile` | Provider | Settings |
| --- | --- | --- |
| `chattybox-review` | `cliproxyapi` | Medium reasoning, priority service tier |
| `chattybox-default` | `cliproxyapi` | Proxy defaults |
| `zigcraft` | `zigcraft` | Medium reasoning, `store: false` |
| `custom` (default) | `proxy` | Proxy defaults |

### Network access

Pass the HTTPS `/v1` endpoint and credential as `PROXY_BASE_URL` and `PROXY_KEY`. Each caller supplies its own endpoint and key. For a shared proxy, issue a separate client key per repository so you can revoke one without disrupting the others. Repositories with their own reachable Responses-compatible proxy can leave `tailscale` disabled.

A tailnet-only proxy uses two separate credentials: **Tailscale OIDC** gets the GitHub runner onto the network; the **proxy API key** authorizes requests to the model endpoint. The key does not make a private endpoint reachable from outside the tailnet.

For a private Tailscale proxy, pass `tailscale: true` and set `tailscale-tag` to the one tag authorized by your federated identity (defaults to `tag:ci`). Bind trust to the approved caller repository/default branch and the pinned shared workflow identity (`job_workflow_ref` or `job_workflow_sha`). Restrict the tag to the proxy endpoint.

Runners with `/dev/net/tun` use normal Tailscale networking. Without that device, the workflow starts `tailscaled` in userspace mode with an HTTP proxy on `127.0.0.1:1055`. Only the OpenCode inference process and its children receive the proxy settings. Use the same HTTPS `/v1` URL: CONNECT passes the hostname to Tailscale for MagicDNS resolution and preserves certificate verification against that hostname.

To keep credentials in a caller environment, pass `environment` and protect that environment with a default-branch-only deployment rule. In that environment, set `STATICFISH_PROXY_URL`, `STATICFISH_TS_CLIENT_ID` and `STATICFISH_TS_AUDIENCE` as variables and `CLI_PROXY_API_KEY` as a secret. For publishing, also set the `STATICFISH_APP_ID` variable and `STATICFISH_APP_PRIVATE_KEY` secret there. Do not pass the repository secrets or set same-named credentials at wider scopes. Inference and publishing jobs bind to the caller environment; evidence only runs in the read-only prepare job. With no environment input, callers keep passing `PROXY_BASE_URL`, `PROXY_KEY`, `TS_CLIENT_ID`, `TS_AUDIENCE`, `APP_ID`, and `APP_PRIVATE_KEY` as workflow secrets.

## Repository policy

All fields below are optional.

```json
{
  "model": "YOUR_RESPONSES_MODEL",
  "review_gate": null,
  "review_verdict_json": false,
  "review_authors": ["staticfish-ai[bot]", "github-actions[bot]"],
  "review_required_workflows": [],
  "triage_min_days": 30,
  "triage_label_catalog": ".github/issue-labels.json",
  "context_paths": ["README.md", "src"],
  "slash_edit_paths": ["docs", "src"],
  "slash_max_hunks": 1,
  "audit_paths": ["src/cache", "src/renderer"],
  "audit_label": "automated-audit",
  "catalogs": {
    "locales/fr.json": "locales/en.json",
    "locales/de.json": "locales/en.json"
  },
  "prompts": {
    "review": ".github/prompts/review.md",
    "audit": ".github/prompts/audit.md"
  },
  "prompt_overrides": {
    "triage": ".github/prompts/triage.md"
  }
}
```

The [shared reviewer](../prompts/review.md) prioritizes concrete bugs, regressions, data loss and security risks. It can report no findings. A complete review with at least 80% confidence that meets the caller’s confidence and severity requirements recommends `MERGE` even with advisory findings. Their number alone does not raise severity. Unresolved critical or high findings, insufficient confidence or a partial review call for `DO NOT MERGE`.

The recommendation and the enforced gate are separate. For example, at 85% confidence with one medium finding and passing required CI, a gate of `{ "min_confidence": 80, "block_at": "high" }` passes with `MERGE`. A numeric gate of `80` or `block_at: "medium"` blocks that finding; the shared template then recommends `MERGE WITH FIXES`. Custom templates can still use `MERGE WITH FIXES` for advisory findings. That wording alone does not block a severity-based gate.

- `review_gate: null` is advisory. A number enables `ai-review` and `ai-merge-gate` statuses when publishing; it requires that minimum confidence, a `MERGE` recommendation, and zero critical, high, and medium findings.
- To gate directly on confidence and finding severity, set `"review_gate": { "min_confidence": 75, "block_at": "high" }`. This passes at 75% confidence or higher with zero critical or high findings. Medium and low findings remain visible in the review without blocking this gate. `block_at` accepts `medium`, `high`, or `critical` and includes all more severe findings. The written recommendation and its default 80% guideline are advisory for this policy. Use `publish: true` to post the status, and see the [gate limitations](architecture.md#current-limitations) before requiring `ai-merge-gate` in GitHub.
- `review_verdict_json: true` appends a **Machine Readable Verdict** JSON block to the end of the review. It uses the validated `reviewed_sha`, issue counts (`critical_issues`, `high_priority_issues`, `medium_priority_issues`), `overall_confidence_score`, and `recommendation`. It defaults to `false` and works independently of `review_gate`. Custom gates should read the final block from a comment by the configured publishing App and verify the reviewed base and head match the current PR.
- `review_authors` lists bots whose previous comments can be used for review history. Include the actual App bot login if it differs from `staticfish-ai[bot]`.
- Automatic and manual reviews each start one standalone OpenCode session with the configured model and trusted Markdown prompt. The legacy `full-review` input is ignored. A session can make multiple provider calls within its 55-minute timeout. Unsupported or sensitive changes prevent approval.
- Binary images (`.png`, `.ico`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `.avif`), Blender sources (`.blend`) and binary glTF exports (`.glb`) appear as change metadata only. Other binary formats, including video, block review.
- `review_required_workflows` lists CI workflow paths such as `.github/workflows/ci.yml`. When publishing, every listed workflow must have a successful `pull_request` run verified by GitHub metadata for the current PR, head, and base. Pending, failed, missing, and unverified runs block a configured `review_gate` and produce `DO NOT MERGE` in the machine-readable verdict, when enabled. Workflows for which GitHub omits the PR/base association are unverified. The list is empty by default.
- `safe_markdown: true` makes links, images, HTML and mentions inert in reviews, triage and read-only replies.
- `context_paths` supplies bounded text excerpts for triage and read-only slash commands.
- `triage_label_catalog` reads a tracked JSON object mapping family names to label names and descriptions. With a catalog configured, triage may return `labels` and `body` (empty for labels only), or `skip`. Publication adds only existing catalog labels; the `topics` family stacks and every other family accepts one choice only when empty. Modified or closed issues do not receive stale decisions.
- Triage searches the caller repository for open and closed issues and PRs (including merged PRs), using keywords from the issue title or, if needed, the body. The default prompt links relevant matches in the triage comment.
- Slash commands accept `/staticfish`, `/oc`, or `/opencode` followed by a request. For edits use `/staticfish edit path/to/file request`. `slash_edit_paths` is empty by default. Hidden files and agent configuration are protected. The target must already exist; on a PR conversation the target must be unchanged on that PR.
- `audit_paths` rotate weekly. An optional caller dispatch input named `audit_path` can select one of those paths. Create `audit_label` in advance if configured.
- `catalogs` maps target JSON files to their source-of-truth JSON files. The pinned files are split into deterministic key-path batches for inference, then every batch is validated and merged against the originals before publication. Each file is limited to 6 MB, the combined catalog artifact to 20 MB, and each individual key/value must fit a 60 KB batch. A failed batch prevents publication. The validator checks supplied key paths, compatible string placeholders, and mode-specific key changes; the model may not complete every translation in one run.
- `prompts` appends repository-specific Markdown to the default task prompt; use it for project priorities, e.g. renderer lifecycle, coordinate math, or module-specific focus.
- `prompt_overrides` replaces the default task Markdown by task name. Files must be tracked on the trusted default-branch revision, nonempty, and at most 16 KB per override. If both settings target a task, the override replaces the default and `prompts` is appended after it. Write review templates as ordinary Markdown. The runner supplies the verdict instructions when `review_gate` or `review_verdict_json` is enabled. Neither setting changes `smoke` or `evidence`.
- The [default prompts](../prompts) cover review, audit, triage, and the other supported tasks. The test-writer and visual Markdown are opt-in reference templates for future workflow integrations; they are not callable tasks today.

### Repository templates

With no explicit mapping, `.github/staticfish/<task>.md` **replaces** the shared task template. Start from the [shared review template](../prompts/review.md) and tailor the headings and recommendation criteria. The same trusted branch, 16 KB limit and response contract apply. Shadow falls back to `review.md`; both translation tasks fall back to `i18n.md`. Smoke and evidence ignore these files. Existing `prompts` or `prompt_overrides` mappings take precedence and disable discovery for that task. Keep `prompts` for short append-only guidance.

### One policy for multiple locales

Add these fields to `.github/staticfish-ai.json` and pass `locale: ${{ inputs.locale }}` as in the [translation caller](../examples/staticfish-translations.yml):

```json
{
  "locales": ["fr", "de", "pt-BR"],
  "catalogs": {
    "packages/i18n/src/dashboard/{locale}.json": "packages/i18n/src/dashboard/en.json",
    "apps/docs/i18n/{locale}/code.json": "apps/docs/i18n/en/code.json"
  }
}
```

One run selects one allowlisted locale. All targets must use `{locale}` and expand to distinct existing JSON files. Sources stay fixed. Proposal branches include the locale and revision. Existing literal mappings work unchanged without a locale input.

### Verify a merge gate

Set `review_gate` and `review_verdict_json: true` on the default branch. Set `STATICFISH_BOT_ID` to the publishing bot's numeric **user ID**, not the App ID. Copy the [verification job](../examples/staticfish-verify.yml) into CI and require it before merge validation. Match the review trigger and eligibility rules. If your review caller has another name, set `review-workflow` to its full path, e.g. `.github/workflows/opencode-pr.yml`. Pass the same `config-path` as the reviewer. Outside PR events supply trusted `pr-number`, `base-sha` and `head-sha`.

The read-only verifier waits up to an hour for the latest App status, a completed successful review workflow and an App verdict bound to the same run, PR, base, head and policy blob. It rechecks the live PR and applies the base policy. Run a fresh review after upgrading: older reports lack the run marker. Trigger fresh validation when the base advances. Avoid circular dependencies: the review must not require the workflow that waits on it.
