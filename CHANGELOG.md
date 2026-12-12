# Changelog

All notable changes to `@atoc/genenvs` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [2.1.0]

### Added
- `--only <all|configmap|secret>` and `--namespace <name>` options on `genenvs kubernetes` (`--only configmap` emits `ConfigMap` YAML without secret decryption or `--allow-plaintext-secrets`).
- `sourceEnv?: string` metadata on `ArkEnv.meta()`, `SchemaNode.meta`, and `RenderedEnvVariable` (populated from `secretEnv(...)` or `.configure({ secret: true, sourceEnv })` for External Secrets Operator / Vault manifest generation).
- Optional `description?: string` parameter on `secretEnv(name, description?)` and non-empty name validation in `secretEnvVar(name)`.
- Inline `--option=value` syntax for value flags and repeatable `--project` flags in the CLI.

### Fixed
- Top-level `genenvs --help` and `genenvs -h` now display help and exit `0` instead of reporting an unknown command.
- Unknown CLI flags now fail with `Unknown option: ...` instead of being treated as positional arguments.
- Updated stale monorepo README link and spacing typo in `genenvs init` templates.

### Documentation
- Added `docs/secrets-with-sops.md` and `docs/delivery-adapters.md` (covering `exec`, Kubernetes ESO/Vault/`kubeseal`/Kustomize/CI patterns, RAM-backed Ansible extra-vars, and static files) and aligned `README.md` examples.

## [2.0.3]

### Documentation
- Overhauled `README.md` with a concise workflow diagram, verified Quick Start and Secrets examples (including nested `.env` flattening and real generated outputs), CLI Commands/Options and `ExportConfig` reference tables, and plain-English descriptions aligned with the codebase.

## [2.0.2]

### Fixed
- Normalized `bin.genenvs` in `package.json` to `"dist/index.js"` to avoid `npm publish` normalization warnings.
- Removed the unsupported timeout argument on `beforeAll()` in `src/cli.test.ts` for Bun 1.3.0 compatibility.
- Added `CI_JOB_TOKEN` fallback authentication in `.gitlab-ci.yml` for GitLab Package Registry publishing.

## [2.0.1]

### Added
- Explicit `"engines": { "bun": ">=1.3.0" }` declaration and included `CHANGELOG.md` in published package files.
- GitHub Actions OIDC Trusted Publishing workflow (`.github/workflows/publish-genenvs.yml`) for parallel npmjs.com releases alongside GitLab CI.

### Documentation
- Added a `Why genenvs?` overview and an end-to-end `Secrets with sops + age` workflow guide in `README.md`.
- Updated `## Installation` for direct `bun add @atoc/genenvs` installs from npmjs.com alongside the GitLab registry option.

## [2.0.0]

### Breaking Changes
- Upgraded `arktype` dependency from `^2.1.23` to `^3.0.6` (zero transitive dependencies).
- In ArkType 3, `.configure(...)` and `.describe(...)` must be chained **before** `.default(...)` because `.default(...)` returns a default node without `.configure()`.

### Changed
- Updated `ArkEnv` module augmentation to `declare module "arktype"`.
- Updated `getSchemaDescriptions()` to read `schema.json ?? schema.configure?.().json` and added a `WeakSet` cycle guard while preserving shared DAG sub-schema traversal.
- Suppressed `Changed working directory to:` banner on `genenvs diff --cwd` so piped unified diffs start directly with `---` / `+++` headers.
- Fixed `genenvs list` to await `printProjects()`, load modules through `loadEnvironmentForCli()` (suppressing secret-bearing import errors), and sort environments/projects deterministically.
- Documented `genenvs list`, Bun `>= 1.3.0` requirement, and ArkType 3 `.configure()` ordering; removed stale `.env.example` reference from `genenvs init` template.
- Added consumer `tsc --noEmit` verification and temp directory cleanup in `scripts/verify-artifact.ts`.

## [1.1.0]

### Added
- `stripPrefix` option in `makeConfig()` so multiple apps with overlapping top-level keys (such as `database`) can share one schema cleanly across `.env`, `.yaml`, `.toml`, and `.js`/`.ts`.
- `secretEnv()` and `secretEnvVar()` helpers for required runtime secrets from `process.env` that redact safely in `check`/`diff`/`manifest`/`--dry-run` and fail closed on plaintext output when unset.
- `genenvs manifest --allow-plaintext-secrets` flag for protected delivery pipelines.
- Unified hunk diff (`@@ ... @@` with 3 context lines) in `genenvs diff`.

### Changed
- Modularized `src/index.ts` into `types.ts`, `secrets.ts`, `schema.ts`, `render.ts`, `diff.ts`, `init.ts`, `cli.ts`, and `cli`-free `index.ts`; removed `lodash` dependency.
- Fixed shared DAG reference handling and stripped `$schema` from `makeEnv()` rest overrides.

## [1.0.x]

### Added
- Initial Bun-native environment configuration generator supporting `.env`, `.js`, `.ts`, `.yaml`/`.yml`, and `.toml` outputs from a single typed ArkType schema.
- CLI commands: `generate`, `check`, `diff`, `manifest`, `kubernetes`, `exec`, `init`, `list`, and `help`.
- Destination path traversal, symlink-escape, source-overwrite, duplicate-target, and prototype-pollution guards, plus atomic temp-file staging with rollback and secret redaction policies (`error`, `redact`, `include`).
