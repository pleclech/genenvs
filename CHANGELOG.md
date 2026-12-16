# Changelog

All notable changes to `@atoc/genenvs` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project adheres to [Semantic Versioning](https://semver.org/).

## [2.5.1]

### Fixed
- Serialize `Date` values as ISO-8601 strings in `.env` files and `RenderedEnvVariable` collection instead of empty objects, and reject invalid (`NaN`) `Date` values.

### Documentation
- Added [Custom Types & Serialization](./docs/api.md#custom-types--serialization) in `docs/api.md` (and linked it from `README.md`), covering built-in ArkType keywords, `.narrow(...)`/`.pipe(...)` custom validators, custom class serialization rules, and standalone-binary-friendly file organization.

## [2.5.0]

### Added
- `--out-dir <path>` option on `generate` and `diff --disk` to write or compare `<path>/<dirs>/<file>` directly from caller cwd without a `.envs` wrapper (and composable with `--flat` for single-directory flattening).
- `./envs` auto-discovery when `--cwd` is omitted and `.` contains no `*.env.ts` modules (while `init [dir]` scaffolds into `./envs` by default or a custom directory).
- Per-command help (`genenvs <command> --help` and `genenvs help <command>`) without interfering with `exec` child arguments after `--`.

### Fixed
- Scoped caller-relative path resolution across `--cwd`, `import`, `secrets`, `exec`, `--out-dir`, `--rebase`, and `--watch`.
- Hardened secret sanitization and redaction across `docs --format json-schema` (mutually recursive `scope()` `$defs`, direct and named nested index signatures, recursive array/tuple index values, refined/union string key signatures, and morph `in`/`out`), `diff --disk` (`.env` multiline/commented keys and non-`.env` heuristic blocking), `redactSecretValue`, and `resolveSchemaSecretMetadata`.
- Preserved leaf morphs and `.pipe(...)` container defaults/transforms during `makeEnv()` recovery when a refined `secretEnvVar(...)` is unset.
- Tightened symlink/ancestor traversal checks (`assertNoSymlinkedAncestors`), Kubernetes DNS label/subdomain validation, `.env` carriage-return/quote safety (`quoteEnvString`), dual-instance `ArkErrors` detection, and packed-artifact external `arktype` resolution.

### Documentation
- Overhauled [README.md](./README.md), [docs/cli-reference.md](./docs/cli-reference.md), [docs/secrets.md](./docs/secrets.md), [docs/delivery-adapters.md](./docs/delivery-adapters.md), and [docs/api.md](./docs/api.md) for newcomer clarity, `--out-dir` vs `--rebase` vs `--flat` workflows, explicit `--secrets-*` discovery behavior, and CLI/API parity.

## [2.4.1]

### Added
- GitHub Releases workflow (`.github/workflows/release-binaries.yml`) cross-compiling minified standalone CLI binaries (`linux-x64`, `linux-arm64`, `darwin-arm64`, `darwin-x64`) packaged as `.tar.gz` archives with `SHA256SUMS.txt` and end-to-end zero-`node_modules` smoke tests.
- Built-in `@atoc/genenvs` `Bun.plugin` (`build.module`) virtual module resolver in compiled binaries so `*.env.ts` modules execute with zero `node_modules` at runtime.

### Fixed
- Shared in-memory `secretOverrides` via `globalThis[Symbol.for("@atoc/genenvs/secretOverrides")]` so `--secrets-json`, `--secrets-yaml`, and `--secrets-env` work across dual module instances (compiled binaries and global `bunx` installs).
- Skipped `*.override.env.ts` alongside `base.env.ts` in `genenvs diff --all --disk` to prevent false drift from gitignored local overrides.
- Added `--minify` to `build:binary` and unified cross-platform compiled-binary detection (`/$bunfs/`, `B:/~BUN/`, `B:\\~BUN\\`).

### Documentation
- Documented standalone `.tar.gz` binary downloads on GitHub Releases and `*.override.env.ts` skipping in `README.md`.

## [2.4.0]

### Added
- `--secrets-env <path|->` option on `generate`, `manifest`, `kubernetes`, `exec`, `secrets`, and `explain` to load `.env` secret overlays in memory from files or stdin (`-`).
- Kubernetes `ExternalSecret` (`--only external-secret`) and combined GitOps `ConfigMap` + `ExternalSecret` (`--only gitops`) output on `genenvs kubernetes` with `--secret-store`, `--secret-store-kind` (`ClusterSecretStore` | `SecretStore`), and `--remote-key-prefix`, requiring no secret decryption or `--allow-plaintext-secrets`.
- `genenvs diff --all --disk` to check every non-base environment against committed files on disk in one CI command.
- `genenvs explain <env> <key>` to trace rendered `.env` variable names and schema dot-paths across projects and output formats with schema↔ENV cross-linking, per-target value/description reporting, secret redaction, and `--secrets-*` availability checks.

### Fixed
- Stripped leading UTF-8 BOM (`\uFEFF`) in `parseDotEnv` and `loadSecretsInput` (`json`, `yaml`, `env`).
- Validated `--secret-store` as RFC 1123 DNS subdomains (allowing dots up to 253 characters) and rejected ASCII control characters in `--remote-key-prefix`.

### Documentation
- Added KeePassXC (`keepassxc-cli`) and "Piping from Any Secret Manager" recipes (`sops`, HashiCorp Vault, AWS Secrets Manager, 1Password `op`, Bitwarden `bw`, KeePassXC) in `docs/secrets-with-sops.md`, updated Pattern A (`--only gitops`) in `docs/delivery-adapters.md`, and synced `README.md`.

## [2.3.0]

### Added
- `genenvs import <file | name=file>...` command to bootstrap `base.env.ts` and inherited `<env>.env.ts` modules from existing `.env` / `.env.example` files with conservative type inference (`boolean`, `number.integer`, `number`, `string`), `.describe(...)` comment extraction, `--dry-run`, `--project <name>`, and automatic secret detection (`secretEnv`) across key names, PEM private keys, provider tokens, credential-bearing URLs, and JWTs without writing plaintext secrets into TypeScript files.
- `--extract-secrets-yaml <path|->` option on `genenvs import` to emit detected secret `KEY: value` pairs as a `0600` YAML file or pure YAML on stdout (routing status logs to stderr) for one-step piping into `sops -e`.

### Documentation
- Added Team Local Development guidance (shared committed defaults + gitignored `*.override.env.ts` using `withEnv`) and the `genenvs import --extract-secrets-yaml - | sops -e` migration example in `docs/secrets-with-sops.md` and `README.md`.
- Updated `README.md` (stack-agnostic tagline/installation wording, Quick Start `import` examples, `--secrets-yaml -` piping, `0600` secret file permissions, `diff --disk` flags, and `hasSecrets?` API metadata) and added `description` / `keywords` metadata to `package.json`.

## [2.2.0]

### Added
- Immutable `ExportEnv.withEnv(env)` method on configs returned by `makeConfig()` (deprecating mutable `setEnv(env)`).
- Options-object overloads `generateEnv(config, options)` and `generateEnvByName(options)` (`GenerateEnvOptions` / `GenerateEnvByNameOptions`), keeping legacy positional signatures as `@deprecated` overloads.
- `genenvs diff <env> --disk` (with `--rebase`, `--flat`, and `--no-env-comments`) to detect drift between rendered configurations and committed files on disk.
- `genenvs docs <env> [--format md|env-example|json-schema]` to generate Markdown variable tables, `.env.example` templates with safe quoting, and sanitized JSON Schema (Draft 2020-12).
- `genenvs secrets <env> [--verify]` to inventory required secret fields across all output formats and preflight-check all `sourceEnv` variables in one pass.
- `--secrets-json <path|->` and `--secrets-yaml <path|->` options on `generate`, `manifest`, `kubernetes`, `exec`, and `secrets` to inject decrypted secrets in memory from files or stdin without touching `process.env` or disk.
- `genenvs generate <env> --watch` for automatic debounced regeneration on `*.env.ts` changes with clean `SIGINT`/`SIGTERM` shutdown.
- `genenvs --version`, `-v`, and `version` command plus exported `VERSION` constant, `description?: string` on `RenderedEnvVariable`, `hasSecrets?: boolean` on `RenderedEnvFile`, and `build:binary` npm script for standalone `bun build --compile` binaries.

### Security
- Enforced `0600` file permissions on secret-bearing generated files (including when replacing existing `0644` files on disk).
- Redacted single- and multi-line `.env` secret values on disk in `diff --disk` and failed closed on secret-bearing non-`.env` files.
- Sanitized `docs --format json-schema` output by stripping `default` and `examples` across properties, `$defs`, and `definitions` on secret fields while marking them `writeOnly: true` and `x-source-env`.
- Switched root/intermediate render and JS serializer accumulators to `Object.create(null)` and removed parent-value interpolation from `getValueFromPath` errors.

### Changed
- `getEnvVar` / `envVar` now throw clear errors on malformed numeric or boolean `process.env` values instead of silently falling back to defaults (while trimming whitespace on boolean values).
- CLI now rejects unsupported flags (`--dry-run`, `--allow-plaintext-secrets`, `--project`, `--rebase`, `--no-env-comments`, `--verify`, `--watch`, `--secrets-json`, `--secrets-yaml`) on commands where they do not apply.
- Updated `genenvs init` templates to use `baseConfig.withEnv(...)`.

### Fixed
- Preserved `Date`, arrays, and functions as leaf types in `DeepPartial`, `DeepPartialReadonly`, and `DotPaths`.
- Fixed `.describe(...)` comment lookups for `.env` schema keys containing underscores by preserving nested structure into `flattenObject`.
- Added circular-reference detection across JS, YAML, and TOML serializers, invalid `Date` rejection in JS and YAML serializers, and control-character escaping in JS comments.
- Fixed `printUnifiedHunkDiff` to emit `\ No newline at end of file` hunks when files differ only in trailing newlines.
- Forwarded `SIGINT` and `SIGTERM` to child processes spawned by `genenvs exec`.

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
