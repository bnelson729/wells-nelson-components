# Notes for AI agents

Read [CONTRIBUTING.md](CONTRIBUTING.md) for how to work on this repository and what belongs in it,
[docs/design-guide.md](docs/design-guide.md) for the shared design, [docs/content-style.md](docs/content-style.md) for
wording, and [PUBLISHING.md](PUBLISHING.md) for releases. A new site follows [ONBOARDING.md](ONBOARDING.md).

- **This repository is public.** Code, tests, docs, commit messages and pull requests never name or describe the
  private sites built on these packages; use generic examples (projects, tasks, lists).
- `main` only takes pull requests, and every merge publishes the changed packages. Each change adds a line under
  `## Unreleased (patch|minor|major)` in the package's `CHANGELOG.md`. After a release, run
  `node scripts/release/sync-changelogs.mjs` in the next pull request (the changelog check asks for it).
- Before pushing, run what CI runs: `npm run build && npm run check && npm run lint && npm run format:check && npm test`.
- A visible change goes on the sandbox's States page; its visual baselines are updated by the Packages workflow on
  the pull request's branch ("update visual baselines").
