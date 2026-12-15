# @atoc/genenvs

[![npm version](https://img.shields.io/npm/v/%40atoc%2Fgenenvs)](https://www.npmjs.com/package/@atoc/genenvs)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](https://github.com/pleclech/genenvs/blob/main/LICENSE)
[![Bun >= 1.3.0](https://img.shields.io/badge/Bun-%3E%3D1.3.0-fbf0df.svg)](https://bun.sh)

Type-safe environment configuration generator for any stack (powered by [Bun](https://bun.sh) and [ArkType](https://arktype.io)). Define your schemas and environment overrides once in TypeScript, then validate, diff, and emit `.env`, `.yaml`, `.toml`, `.js`/`.ts`, Kubernetes YAML, or JSON manifests.

## Why genenvs?

- **Typed single source of truth**: Validate ports, booleans, enums, URLs, and nested objects with ArkType schemas and inheritance (`makeEnv(Schema, baseEnv, overrides)`).
- **Multi-format & multi-app**: Generate `.env`, `.yaml`, `.toml`, `.js`/`.ts`, Kubernetes `ConfigMap`/`Secret` YAML, or JSON manifests from one schema — even when multiple apps share top-level keys (`stripPrefix`).
- **Secret-aware & composable**: Does not invent another encryption format. Keep encrypted secrets in `sops` + `age` (or CI/Vault), validate and diff safely with `[REDACTED]` placeholders, and only pass real secret values in memory at deploy time (`--allow-plaintext-secrets`).

```text
base.env.ts + prod.env.ts  (ArkType schema + environment overrides)
       │
       ├── genenvs check / diff               ──▶ safe without decryption, secrets [REDACTED]
       │
       └── + secrets in memory (sops / CI)    ──▶ .env · .yaml · .toml · .js/.ts · K8s · JSON
```

![genenvs terminal demo](https://raw.githubusercontent.com/pleclech/genenvs/main/docs/demo.svg)

**Contents:** [How It Compares](#how-it-compares) · [Installation](#installation) · [Quick Start](#quick-start) · [Secrets](#secrets-secretenv--sops--age) · [Multi-App & Formats](#multi-app-exports--formats) · [CLI Reference](#cli-reference) · [Programmatic API](#programmatic-api) · [Guides](#guides) · [Development](#development)

## How It Compares

| Tool | Primary job | How `genenvs` differs |
| --- | --- | --- |
| **ArkEnv / T3 Env** | Runtime `process.env` validation inside JS/TS apps | `genenvs` runs at build/deploy time to **generate, diff, and check** config files (`.env`, YAML, TOML, JS/TS, K8s) for **any** language or stack. They pair well together. |
| **dotenvx** | Encrypting `.env` files and injecting them at runtime | `genenvs` adds typed ArkType schemas, environment inheritance, and multi-format output, while delegating encryption to standard tools (`sops`/`age`, CI, Vault). |
| **CUE / Dhall / Jsonnet** | Dedicated configuration languages with schema validation | `genenvs` uses plain **TypeScript + ArkType** — no new DSL to learn, full IDE autocomplete, and built-in secret redaction (`[REDACTED]`). |
| **Helm / Kustomize** | Kubernetes-specific templating and overlays | `genenvs` covers both Kubernetes (`ConfigMap`/`Secret`/`ExternalSecret`) **and** non-K8s targets (`.env`, YAML, TOML, Docker/systemd `exec`) from one schema. |

## Installation

Requires **Bun >= 1.3.0** to run the CLI (your target apps and services can be in any language; uses Bun-native TypeScript loading, Glob, file I/O, and process APIs, so Node.js is not supported as the CLI runtime).

```bash
bun add @atoc/genenvs
```

For CI runners or stacks without Bun installed, standalone prebuilt CLI binaries (`genenvs-linux-x64.tar.gz`, `genenvs-linux-arm64.tar.gz`, `genenvs-darwin-arm64.tar.gz`, `genenvs-darwin-x64.tar.gz`) are published on [GitHub Releases](https://github.com/pleclech/genenvs/releases), or can be built locally with `bun run build:binary`. Compiled binaries resolve `import ... from "@atoc/genenvs"` using their built-in runtime (no `node_modules` needed at runtime; keep `@atoc/genenvs` installed locally only for editor TypeScript autocomplete).

<details>
<summary>Alternative: install from the GitLab Package Registry</summary>

Add to `.npmrc`:

```ini
@atoc:registry=https://git-lab.atouchofcode.com/api/v4/projects/167/packages/npm/
```

</details>

## Quick Start

Fastest way to scaffold a working 3-file setup (`env-examples/base.env.ts`, `local.env.ts`, `prod.env.ts`):

```bash
bunx genenvs init
```

Already have `.env` files? Import them into typed `base.env.ts` + `<env>.env.ts` modules:

```bash
bunx genenvs import .env
bunx genenvs import local=.env.local prod=.env.prod
```

Or define one by hand:

> **Conventions:** Name environment modules `<env>.env.ts` in your working directory (or pass `--cwd <dir>`). Each environment module must `export const config`; `base.env.ts` is reserved for shared schemas/defaults and skipped by `genenvs list`.

1. Define your base schema and export target (`base.env.ts`):

```ts
import { envVar, makeConfig, makeEnv, type } from "@atoc/genenvs";

const DatabaseSchema = type({
  host: type("string").describe("Database host").default(envVar("DB_HOST", "localhost")),
  port: type("number.integer").default(envVar("DB_PORT", 5432)),
  name: type("string").default("app"),
});

export const EnvSchema = type({
  env: "string",
  database: DatabaseSchema,
});

export const baseEnv = makeEnv(EnvSchema, {
  env: "base",
  database: {},
});

export const config = makeConfig(baseEnv, {
  file: "config.yaml",
  dirs: ["./config"],
  keys: [".database"], // type-checked dot-paths from the schema root
});
```

> **ArkType 3 note:** Always call `.describe(...)` and `.configure(...)` **before** `.default(...)`. Calling `.configure(...)` after `.default(...)` throws a runtime error in ArkType 3.

2. Override only what changes per environment (`local.env.ts`):

```ts
import { makeEnv } from "@atoc/genenvs";
import { baseEnv, config as baseConfig, EnvSchema } from "./base.env";

export const localEnv = makeEnv(EnvSchema, baseEnv, {
  env: "local",
  database: { port: 5433 },
});

// Returns a new config bound to localEnv without mutating baseConfig
export const config = baseConfig.withEnv(localEnv);
```

3. Generate files:

```bash
bunx genenvs generate local
```

Produces `config/config.yaml`:

```yaml
# file generated on: 2026-12-12T08:00:00.000Z - do not edit all modification will be lost !

database:
  # Database host
  host: "localhost"
  port: 5433
  name: "app"
```

## Secrets (`secretEnv` + `sops` / `age`)

> **Important:** `genenvs` does **not** encrypt or store secrets. Marking a field as secret only tells `genenvs` to hide it as `[REDACTED]` in `--dry-run`, `check`, `diff`, and `manifest`, and to refuse plaintext output unless you pass `--allow-plaintext-secrets`. Keep real secrets encrypted in an external tool like `sops` + `age` or your CI secret store.

Use `secretEnv("VAR_NAME", "Optional description")` for a required secret string backed by `process.env[name]`, or `secretEnvVar("VAR_NAME")` inside `.default(...)` when composing custom schemas:

```ts
// prod.env.ts
import { makeConfig, makeEnv, secretEnv, type } from "@atoc/genenvs";

const Schema = type({
  env: "string",
  db: {
    host: "string",
    pass: secretEnv("DB_PASS"),
  },
  api: {
    key: secretEnv("API_KEY", "Upstream API key"),
  },
});

export const config = makeConfig(
  makeEnv(Schema, { env: "prod", db: { host: "10.0.1.10" }, api: {} }),
  { project: "api", file: ".env", dirs: ["./api"], keys: [".env", ".db", ".api"] },
);
```

Validate schemas and inspect diffs **without decrypting secrets**:

```bash
# Safe without decryption keys: exits 0 on valid schemas, redacts secrets
bunx genenvs check
bunx genenvs diff stage prod
```

Example `genenvs diff stage prod` output:

```diff
--- stage:api/.env
+++ prod:api/.env
@@ -1,4 +1,4 @@
-ENV="stage"
-DB_HOST="10.0.0.10"
+ENV="prod"
+DB_HOST="10.0.1.10"
 DB_PASS="[REDACTED]"
 API_KEY="[REDACTED]"
```

At deploy time, inject decrypted secrets in memory — prefer **diskless** process injection (`exec`) or GitOps/CI pipelines over writing plaintext files to disk:

```bash
# Zero-disk-write: inject into a child process in memory
sops exec-env secrets.prod.enc.yaml 'bunx genenvs exec prod --project api --allow-plaintext-secrets -- bun run start'

# GitOps ConfigMap + ExternalSecret (no decryption keys needed) vs. imperative CI apply
bunx genenvs kubernetes prod --project api --only gitops --namespace prod --secret-store vault-backend
bunx genenvs kubernetes prod --project api --only configmap --namespace prod
sops exec-env secrets.prod.enc.yaml 'bunx genenvs kubernetes prod --project api --namespace prod --allow-plaintext-secrets | kubectl apply -f -'

# Or pass decrypted secrets over stdin (YAML, JSON, or .env) / emit a JSON manifest / write files (add generated secret files to .gitignore!)
sops -d secrets.prod.enc.yaml | bunx genenvs generate prod --secrets-yaml - --allow-plaintext-secrets
sops -d --output-type dotenv secrets.prod.enc.env | bunx genenvs exec prod --secrets-env - --allow-plaintext-secrets -- bun run start
keepassxc-cli show -a Notes -q vault.kdbx 'MyApp/local' | bunx genenvs exec local --secrets-yaml - --allow-plaintext-secrets -- bun run start
sops exec-env secrets.prod.enc.yaml 'bunx genenvs manifest prod --allow-plaintext-secrets'
sops exec-env secrets.prod.enc.yaml 'bunx genenvs generate prod --allow-plaintext-secrets'
```

Both `--allow-plaintext-secrets` checks and `secretEnv()` variables stop with an error instead of leaking or writing empty values:

```text
Error: prod: secret field <db.pass> requires an explicit rendering policy
Error: prod: required secret environment variable <DB_PASS> for field <db.pass> is not set
```

## Multi-App Exports & Formats

### Sharing one schema across apps (`stripPrefix`)

When two apps use overlapping top-level keys (such as `database`), group them under a prefix in your shared schema, then use `stripPrefix` to remove that prefix in each generated file — e.g. `.scoring.database` becomes `database` in `scoring/db.yaml`:

```ts
export const config = makeConfig(
  env,
  {
    project: "scoring",
    file: "db.yaml",
    dirs: ["./scoring"],
    stripPrefix: ".scoring",
    keys: [".scoring.database", ".scoring.host"],
  },
  {
    project: "workflow",
    file: "db.yaml",
    dirs: ["./workflow"],
    stripPrefix: ".workflow",
    keys: [".workflow.database"],
  },
);
```

Produces `scoring/db.yaml` (and `workflow/db.yaml` with `database: "workflow_db"`):

```yaml
# file generated on: 2026-12-12T08:00:00.000Z - do not edit all modification will be lost !

database: "scoring_db"
host: "10.0.1.10"
```

### Supported Formats

| Format | Target | Notes |
| --- | --- | --- |
| ENV | `.env` file | Flattens nested keys with `_`, uppercases names (plus optional `prefix`), JSON-encodes arrays/leaf objects, writes `null`/`undefined` as `null`, rejects colliding names |
| YAML | `.yaml` / `.yml` file | Standards-compliant YAML |
| TOML | `.toml` file | Standards-compliant TOML (rejects `null` and `undefined`, which TOML does not support) |
| JS / TS | `.js` / `.ts` file | ES module default exports (`.ts` adds `as const`) |
| Kubernetes YAML | `genenvs kubernetes` | Multi-document `ConfigMap` + `Secret` stream on stdout |
| JSON manifest | `genenvs manifest` | Sorted `schemaVersion: 1` JSON artifact list on stdout |

Schema `.describe(...)` annotations are emitted as comments across all file formats (omit with `--no-env-comments`).

### Path & Write Safety

- Outputs must stay inside the target directory (`--cwd`, or `--rebase <dir>` / `--rebase <dir> --flat`): no absolute paths, `..` traversal, symlinks along the destination path, duplicate destinations, prototype-control segments (`__proto__`, `constructor`, `prototype`), or overwriting `.env.ts` source files.
- Real writes check every destination before modifying anything, write via temporary files preserving existing file modes (or enforcing `0600` on secret-bearing generated files), and roll back committed files if any write fails.

## CLI Reference

### Validate & Inspect

| Command | Description | Secrets & errors |
| --- | --- | --- |
| `genenvs check` | Validate all `*.env.ts` schemas, paths, and serializers | Never prints values; hides raw import error messages to avoid secret leaks (run `bun <env>.env.ts` locally for the full stack trace) |
| `genenvs diff <left> <right>` | Print unified hunk diffs (`@@ ... @@`) across two envs | Redacts secrets as `[REDACTED]`; exits `0` when identical, `1` when different |
| `genenvs diff <env> --disk` | Compare rendered output against committed files on disk (ignoring generated timestamp headers) | Redacts secret `.env` keys from disk before diffing; refuses secret-bearing non-`.env` files; exits `0` when in sync, `1` on drift or missing files |
| `genenvs diff --all --disk` | Compare every environment against committed files on disk (skips `base.env.ts` and `*.override.env.ts`; assumes per-env output paths) | Same secret-safe disk checks across all envs; exits `0` when all are in sync, `1` if any drifted |
| `genenvs explain <env> <key>` | Trace a rendered ENV variable name or schema dot-path across projects and output files | Redacts secrets (`[REDACTED]`) and shows `Source env` (`set`/`unset`) without printing secret values |
| `genenvs docs <env>` | Print variable documentation as a Markdown table (`--format md`), `.env.example` (`--format env-example`), or JSON Schema (`--format json-schema`) | Redacts secrets (`[REDACTED]` in Markdown, empty in `.env.example`, `writeOnly: true` with no `default` in JSON Schema) |
| `genenvs secrets <env>` | List required secret environment variables (or verify availability with `--verify`) | Never prints secret values; `--verify` exits `1` listing all missing secrets |
| `genenvs list` | List projects, files, and keys across `*.env.ts` (skips `base.env.ts`) | Hides raw import error messages; exits `1` on failure |
| `genenvs init` | Scaffold `env-examples/` (`base.env.ts`, `local.env.ts`, `prod.env.ts`, `README.md`) | Fails without overwriting if any target file exists |
| `genenvs import <file \| name=file>...` | Import `.env` / `.env.example` files into `base.env.ts` + `<env>.env.ts` | Auto-detects secrets (`secretEnv`), never writes plaintext secrets into `.env.ts`; optionally extracts secrets via `--extract-secrets-yaml <path\|->` |

### Generate & Deliver

| Command | Description | Secrets behavior |
| --- | --- | --- |
| `genenvs generate <env>` | Write configured files (`--dry-run` previews without writing, `--watch` regenerates on `*.env.ts` changes) | Rejects marked secrets unless `--allow-plaintext-secrets` (`--dry-run` redacts) |
| `genenvs manifest <env>` | Print deterministic JSON (`schemaVersion: 1`) on stdout | Redacts by default; requires `--allow-plaintext-secrets` for plaintext |
| `genenvs kubernetes <env>` | Stream deterministic K8s `ConfigMap` / `Secret` / `ExternalSecret` YAML on stdout (`--only`, `--namespace`) | `--only configmap`, `external-secret`, and `gitops` need no secret decryption; `Secret` emission requires `--allow-plaintext-secrets` |
| `genenvs exec <env> -- <cmd...>` | Spawn `<command...>` with `.env` vars injected directly (no shell/files) | Requires `--allow-plaintext-secrets` when secret fields are selected; returns child exit code |

Run `genenvs help` (or `genenvs --help`) for inline usage. Options with values also accept `--option=value` syntax. All other commands exit `0` on success and `1` on validation, secret-policy, path, or runtime error (`diff` also exits `1` when outputs differ).

### Options

| Option | Commands | Description |
| --- | --- | --- |
| `--cwd <path>` | All | Working directory containing `*.env.ts` modules (default: `.`) |
| `--project <names>` | `generate`, `check`, `diff`, `explain`, `docs`, `secrets`, `manifest`, `kubernetes`, `exec`, `import` | Comma-separated or repeatable project filter (single project name with `import`) |
| `--allow-plaintext-secrets` | `generate`, `manifest`, `kubernetes`, `exec` | Permit `secret: true` fields in generated or delivered output |
| `--secrets-json <path\|->` | `generate`, `manifest`, `kubernetes`, `exec`, `secrets`, `explain` | Load secret key/value pairs in memory from a JSON file or stdin (`-`) |
| `--secrets-yaml <path\|->` | `generate`, `manifest`, `kubernetes`, `exec`, `secrets`, `explain` | Load secret key/value pairs in memory from a YAML file or stdin (`-`) |
| `--secrets-env <path\|->` | `generate`, `manifest`, `kubernetes`, `exec`, `secrets`, `explain` | Load secret key/value pairs in memory from a `.env` file or stdin (`-`) |
| `--extract-secrets-yaml <path\|->` | `import` | Write detected secrets from a single imported `.env` as `0600` YAML or stdout (`-`) for piping into `sops` |
| `--dry-run` | `generate`, `init`, `import` | Preview outputs without writing files |
| `--disk` | `diff` | Compare rendered outputs against files on disk (supports `--all`, `--rebase`, `--flat`, `--no-env-comments`) |
| `--all` | `diff --disk` | Check every `<env>.env.ts` environment against disk (skips `base.env.ts` and `*.override.env.ts`, takes no env argument) |
| `--verify` | `secrets` | Verify required `sourceEnv` secrets are set and non-empty |
| `--watch` | `generate` | Watch `*.env.ts` files and regenerate on changes |
| `--format <type>` | `docs` | Output format: `md` (default), `env-example`, or `json-schema` |
| `-v`, `--version` | Top-level | Print CLI version and exit |
| `--rebase <path>` | `generate`, `diff --disk` | Write outputs under `<path>/.envs` instead of `--cwd` (or compare against `<path>/.envs` with `diff --disk`) |
| `--flat` | `generate`, `diff --disk` | Write/compare all files directly under `<path>` with no subdirectories (requires `--rebase`) |
| `--only <type>` | `kubernetes` | Filter generated K8s resources: `all` (default), `configmap`, `secret`, `external-secret`, or `gitops` (`ConfigMap` + `ExternalSecret`) |
| `--namespace <name>` | `kubernetes` | Set `metadata.namespace` on generated Kubernetes resources |
| `--secret-store <name>` | `kubernetes --only external-secret\|gitops` | `SecretStore` / `ClusterSecretStore` name (default: `default`) |
| `--secret-store-kind <kind>` | `kubernetes --only external-secret\|gitops` | Store kind: `ClusterSecretStore` (default) or `SecretStore` |
| `--remote-key-prefix <prefix>` | `kubernetes --only external-secret\|gitops` | Override `remoteRef.key` prefix (default: `<env>/<project>`) |
| `--no-env-comments` | `generate`, `diff --disk` | Omit generated file headers across all formats (and field comments in `.env` outputs) |

## Programmatic API

### Schemas & Env Vars

- `type`, `ArkErrors` — Re-exported from `arktype`.
- `envVar(name, defaultValue)` — Returns a lazy getter reading `process.env[name]` coerced to `typeof defaultValue` (`string | number | boolean`). Throws on malformed numeric or boolean `process.env` values when set.
- `getEnvVar(name, defaultValue)` — Reads and coerces `process.env[name]` immediately. Throws on malformed numeric or boolean `process.env` values when set.
- `secretEnv(name, description?)` — Shorthand for `type("string").configure({ secret: true, sourceEnv: name, description }).default(secretEnvVar(name))`.
- `secretEnvVar(name)` — Returns a lazy getter for a required secret env var (redacted when unset; throws on `secrets: "include"` if missing or empty).

### Build, Render & Write

- `makeEnv(schema, base, ...overrides)` — Deep-merges partial overrides and validates the result against an ArkType schema (`$schema` attached).
- `makeConfig(env, ...exports)` — Binds export targets (deduplicating `file` + `files`) and returns `{ env, paths, withEnv, setEnv }` (`withEnv` returns a new config without mutating the base; `setEnv` is deprecated).
- `renderEnv(config, options)` — Renders all configured files in memory without touching disk and returns `readonly RenderedEnvFile[]` (`{ path, content, project, format, hasSecrets?, variables? }`, where each variable has `{ name, value, secret, sourceEnv?, description? }`). `secrets` defaults to `"error"` (pass `"redact"` or `"include"`).
- `generateEnv(config, options): Promise<void>` — Writes generated files for a `config` object with path validation, temp-file staging, and rollback on failure (legacy positional overload is deprecated).
- `generateEnvByName(options): Promise<void>` — Loads `./<envName>.env.ts` from `options.cwd ?? process.cwd()` and calls `generateEnv(...)` (legacy positional overload is deprecated).

### `renderEnv` Example

```ts
import { renderEnv } from "@atoc/genenvs";
import { config } from "./prod.env";

const artifacts = renderEnv(config, {
  generatedAt: new Date("2026-01-01T00:00:00.000Z"),
  outputRoot: "/virtual/output",
  noEnvComments: true,
  secrets: "redact",
});

for (const artifact of artifacts) {
  console.log(artifact.project, artifact.format, artifact.path);
  if (artifact.format === "env") console.log(artifact.variables);
}
```

Output:

```text
api env /virtual/output/api/.env
[
  { name: "ENV", value: "prod", secret: false },
  { name: "DB_HOST", value: "10.0.1.10", secret: false },
  { name: "DB_PASS", value: "[REDACTED]", secret: true, sourceEnv: "DB_PASS" },
  { name: "API_KEY", value: "[REDACTED]", secret: true, sourceEnv: "API_KEY", description: "Upstream API key" }
]
```

### `ExportConfig` Options

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `file` | `string` | Yes | Primary relative output filename (determines serializer by extension) |
| `dirs` | `string[]` | Yes | Relative output directories |
| `keys` | `DotPaths<T>[]` | Yes | Type-checked dot-notation paths to export (e.g., `[".database"]`) |
| `files?` | `string[]` | No | Additional filenames sharing the same export settings |
| `project?` | `string` | No | Project identifier for `--project` filtering (defaults to `"default"`) |
| `prefix?` | `string` | No | Prefix prepended to flattened `.env` variable names |
| `stripPrefix?` | `DotPaths<T>` | No | Leading dot-path stripped from keys so one schema serves multiple apps |
| `header?` | `string` | No | Comment header prepended to generated files |

## Guides

- [Secrets with `sops` + `age`](https://github.com/pleclech/genenvs/blob/main/docs/secrets-with-sops.md) — Step-by-step Age key setup, `.sops.yaml`, secret migration via `import --extract-secrets-yaml`, in-memory decryption, team local overrides (`local.env.ts` + `local.override.env.ts`), KeePassXC (`keepassxc-cli`), piping from any secret manager (Vault, AWS Secrets Manager, 1Password, Bitwarden), and key rotation.
- [Delivery Adapters](https://github.com/pleclech/genenvs/blob/main/docs/delivery-adapters.md) — Production patterns for Docker/systemd (`exec`), Kubernetes (`kubernetes`), Ansible RAM-backed extra-vars (`renderEnv` + `/dev/shm`), and static files (`generate`).

## Development

```bash
bun run release:check
bun run build:binary   # compiles a standalone ./dist/genenvs executable
```

Runs frozen lockfile install, `tsc --noEmit`, Biome lint/format, `bun test`, bundle + `.d.ts` build, and packed-tarball smoke + consumer typecheck verification.

## License

[Apache-2.0](https://github.com/pleclech/genenvs/blob/main/LICENSE) · [Changelog](https://github.com/pleclech/genenvs/blob/main/CHANGELOG.md) · [GitHub](https://github.com/pleclech/genenvs) · [GitLab](https://git-lab.atouchofcode.com/pub/libs/genenvs)
