# StaticFish AI

StaticFish AI is an OpenStaticFish project for sharing AI-assisted GitHub workflows under one recognizable bot identity. GitHub Actions runs the jobs, OpenCode runs inference, and the StaticFish AI GitHub App will publish the results.

**Status:** Early design. The reusable workflows and GitHub App are not available for installation yet.

## First release

- **PR review:** Review a pinned diff and publish an advisory comment or an explicitly configured commit status.
- **Issue triage and slash commands:** Triage new issues and respond to authorized maintainer requests. Code edits are opt-in and validated before publication.
- **Scheduled maintenance:** Audit selected modules and maintain translation catalogs for repositories that opt in.
- **Proxy smoke:** Verify a configured provider and model without writing to the repository.

Test generation and visual analysis are planned as optional integrations. Projects supply their own test validation or visual evidence.

See [Architecture](docs/architecture.md) for the workflow boundaries and rollout plan.
