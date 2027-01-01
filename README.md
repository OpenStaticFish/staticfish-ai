# StaticFish AI

StaticFish AI is an OpenStaticFish project for sharing AI-assisted GitHub workflows under one recognizable bot identity. GitHub Actions runs the jobs, OpenCode runs inference, and the StaticFish AI GitHub App will publish the results.

**Status:** The [reusable workflow](.github/workflows/run.yml) is implemented. Run it in dry-run mode with a compatible proxy, or configure a GitHub App for publication. A StaticFish AI App installation is not bundled.

## First release

- **PR review:** Review a pinned diff and publish an advisory comment or an explicitly configured commit status.
- **Issue triage and slash commands:** Triage new issues and respond to authorized maintainer requests. Code edits are opt-in and validated before publication.
- **Scheduled maintenance:** Audit selected modules and maintain translation catalogs for repositories that opt in.
- **Proxy smoke:** Verify a configured provider and model without writing to the repository.

Test generation and visual analysis are planned as optional integrations. Projects supply their own test validation or visual evidence.

## Documentation

- [Quickstart](docs/quickstart.md) — run a proxy smoke test and preview a PR review.
- [Caller examples](examples/) — copy only the workflows you need; all inherit the shared model.
- [Configuration](docs/configuration.md) — tasks, provider profiles, repository policy, and prompts.
- [GitHub App setup](docs/github-app.md) — bot identity, repository permissions, and rollout.
- [Verified review reuse and protected squash](docs/verified-review.md) — opt-in CI integration and caller example.
- [Architecture](docs/architecture.md) — job boundaries, current limitations, and optional integrations.

The docs are plain Markdown with relative links so they can move into a docs site later.

## Development

The runner is TypeScript on Bun. Use the Bun version pinned in [`package.json`](package.json), then run:

```sh
bun install --frozen-lockfile --ignore-scripts
bun run typecheck
bun test
```

The tests use local fixtures and do not need a proxy or GitHub App.
