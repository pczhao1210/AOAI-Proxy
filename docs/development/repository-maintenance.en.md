# Repository maintenance (contributors)

[English](repository-maintenance.en.md) | [简体中文](repository-maintenance.zh-CN.md) | [Docs index](../README.md)

Commit flow and branch promotion: [Git workflow (Chinese)](git-workflow.zh-CN.md). Test suites and gates: [test guide](../../test/README.md).

## Repository hygiene

- Keep long-lived designs and implementation records in [docs/development/](./), not the repository root. One-off scratch files remain local-only.
- Commit source, tests, documentation, reusable [infra/](../../infra/) templates, CI workflows, [config/sample_config.json](../../config/sample_config.json), and [.env.example](../../.env.example). Keep bundled admin assets versioned with intentional admin changes.
- Keep real environment files, all other local configuration files, credential directories, runtime data, and local agents/editor settings out of Git and Docker build contexts. Custom configuration or credential paths outside the default ignored locations need their own ignore rules or should live outside this repository.
- The machine-specific ACI export is retained locally in the ignored temporary directory; reusable deployment assets remain in [infra/](../../infra/). Ignore rules do not remove files or secrets from existing Git history.

## Dependency maintenance (2026-12-25)

- Install only from the repository root. CI and Docker reject engine and peer
  conflicts and skip dependency install scripts. Review any new requirement for
  such scripts before enabling it. Keep `npm audit --audit-level=moderate` and
  check [upstream multipart advisories](https://github.com/fastify/fastify-multipart/security/advisories)
  separately; registry reports can lag provider releases.
- `@azure/identity` pins `@azure/msal-node` to 7.2.5 within its supported
  `^7.1.0` range. Validate token acquisition and reuse before changing that pin.
- `@fastify/static` 10.1.12 and 11.0.0 declare `glob@^14`, which has open
  advisories ([GHSA-w4g8-mp59-hhc3](https://github.com/advisories/GHSA-w4g8-mp59-hhc3),
  [GHSA-ph72-6qx5-m2gq](https://github.com/advisories/GHSA-ph72-6qx5-m2gq)).
  An override scoped to `@fastify/static` selects `glob@^15.0.14`; the plugin
  only calls `glob()` for `wildcard: false`, and those options are unchanged in
  glob 15. Remove the override once a stable `@fastify/static` release depends
  on a patched `glob`. Do not make it a global override.
- Keep `react`, `react-dom` and the Recharts peer `react-is` on matching 19.2.x
  patches. Recheck the full [admin runtime suite](../../test/admin-runtime-stats.test.js)
  before moving to 19.3. Run `npm run build` after browser dependency changes:
  Docker copies [the built admin assets](../../public/admin-app/) without rebuilding them.

## Feature flag cleanup

JSON feature flags require literal booleans, not strings such as `"false"` or
numbers such as `0`. Legacy export/image gates retain their effective AND
semantics when migrated to one canonical switch; disabled beta filtering becomes
`compatibility.anthropic.unknownBetaPolicy: "passthrough"`. Inactive flags are
removed from the editable configuration and reported in Workspace, runtime
`configuration.deprecatedFlags`, and `config.deprecated_flags` logs. Ordinary v3
reloads do not rewrite the file: review and save to persist cleanup. Environment
overrides and profile-disabled persisted settings remain protected. See the
[flag and migration guide](../configuration/feature-flags.zh-CN.md), which lists
every boolean switch, its default, admin entry point, and activation behavior.
