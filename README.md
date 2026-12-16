# @atoc/genenvs

[![npm version](https://img.shields.io/npm/v/%40atoc%2Fgenenvs)](https://www.npmjs.com/package/@atoc/genenvs)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](https://github.com/pleclech/genenvs/blob/main/LICENSE)
[![Bun >= 1.3.0](https://img.shields.io/badge/Bun-%3E%3D1.3.0-fbf0df.svg)](https://bun.sh)

Type-safe environment configuration generator for any stack (powered by [Bun](https://bun.sh) and [ArkType](https://arktype.io)). Define your schemas and environment overrides once in TypeScript, then validate, diff, and emit `.env`, `.yaml`, `.toml`, `.js`/`.ts`, Kubernetes YAML, or JSON manifests.

**Docs:** **README** · [CLI Reference](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md) · [Managing Secrets](https://github.com/pleclech/genenvs/blob/main/docs/secrets.md) · [Delivery Adapters](https://github.com/pleclech/genenvs/blob/main/docs/delivery-adapters.md) · [Programmatic API](https://github.com/pleclech/genenvs/blob/main/docs/api.md)

**On this page:** [Install](#installation) · [Quick Start](#quick-start) · [Secrets](#secrets) · [Formats](#multi-app-exports--formats) · [CLI](#cli--guides)

## Why genenvs?

- **Prevent `.env` drift & typos**: Validate ports, booleans, enums, and nested config with TypeScript and ArkType. Migrate existing `.env` files (`import`), catch CI drift (`diff --disk`), and generate `.env.example` or JSON Schema docs (`docs`).
- **Starts simple, scales to monorepos**: Start with a single app (`local` + `prod` `.env`) and grow to multiple services or packages with `--out-dir`, `--project`, and `stripPrefix` (even when apps use overlapping keys) without rewriting your setup.
- **Any stack, format, or delivery mode**: Emit `.env`, `.yaml`, `.toml`, `.js`/`.ts`, Kubernetes (`ConfigMap`/`Secret`/`ExternalSecret`), or JSON manifests, or inject `.env` variables directly into any process in memory (`exec` for Node, Bun, Go, Rust, Python, Docker, or systemd) without writing files to disk.
- **Secrets redacted by default**: Refuses to emit plaintext secrets unless you pass `--allow-plaintext-secrets`. Validate and diff safely with `[REDACTED]` placeholders, then pair with [`sops`](https://github.com/getsops/sops) + [`age`](https://github.com/FiloSottile/age), CI secrets, Vault, or KeePassXC at deploy time.

**Is `genenvs` a good fit?**
- **Simple project (2+ environments, CI, or teammates):** `bunx genenvs init && bunx genenvs check && bunx genenvs generate local --out-dir .` catches type errors early, keeps `.env.example` in sync, and prevents committing secrets ([Quick Start](#quick-start)).
- **Monorepo / multi-service:** `bunx genenvs generate prod --out-dir .` keeps one shared schema and emits per-service targets like `api/.env` and `worker/config.yaml` ([Multi-App Exports](#multi-app-exports--formats)).
- **When to skip it:** For a solo single-environment script with 3–5 static variables, a plain `.env` is simpler.

![Side-by-side overview: TypeScript schema definition (base.env.ts and prod.env.ts) alongside bunx genenvs check, redacted diff base prod, and dry-run YAML output](https://raw.githubusercontent.com/pleclech/genenvs/main/docs/demo.svg)

> [!NOTE]
> This preview emits `config.yaml` via `genenvs generate`; the Quick Start below uses `file: ".env"` (required for `genenvs exec` and `genenvs kubernetes`).

<details>
<summary>Full demo schema, commands &amp; output (copyable transcript)</summary>

```ts
// base.env.ts
import { makeConfig, makeEnv, secretEnv, type } from "@atoc/genenvs";

export const EnvSchema = type({
  env: "string",
  database: {
    host: type("string").describe("Database host").default("localhost"),
    port: type("number.integer").default(5432),
    pass: secretEnv("DB_PASS", "Database password"),
  },
});

export const baseEnv = makeEnv(EnvSchema, {
  env: "base",
  database: {}, // triggers nested defaults
});
export const config = makeConfig(baseEnv, {
  // `.yaml`/`.toml`/`.js`/`.ts` targets are written by `generate`; `exec` and `kubernetes` read `file: ".env"` targets
  file: "config.yaml",
  dirs: ["./config"],
  keys: [".database"],
});

// prod.env.ts
import { makeEnv } from "@atoc/genenvs";
import { EnvSchema, baseEnv, config as baseConfig } from "./base.env";

const prodEnv = makeEnv(EnvSchema, baseEnv, {
  env: "prod",
  database: { host: "10.0.1.10" },
});
export const config = baseConfig.withEnv(prodEnv);
```

```bash
bunx genenvs check
```

```text
✓ base
✓ prod
Checked 2 environments
```

```bash
bunx genenvs diff base prod
```

```diff
--- base:config/config.yaml
+++ prod:config/config.yaml
@@ -1,6 +1,6 @@
 database:
   # Database host
-  host: "localhost"
+  host: "10.0.1.10"
   port: 5432
   # Database password
   pass: "[REDACTED]"
```

```bash
bunx genenvs generate prod --dry-run
```

```text
generating env file: prod → .../config/config.yaml
```

```yaml
# file generated on: 2026-12-12T08:00:00.000Z - do not edit all modification will be lost !

database:
  # Database host
  host: "10.0.1.10"
  port: 5432
  # Database password
  pass: "[REDACTED]"
```

</details>

## Installation

Run `genenvs` with **Bun >= 1.3.0** *or* as a **standalone prebuilt binary** (no Bun or `node_modules` required; works in Go/Rust/Python repos, Docker images, and CI).

### With Bun (recommended for local dev & IDE autocomplete)

```bash
bun add -d @atoc/genenvs
```

> [!NOTE]
> Install with `-d` for CLI usage (or `bun add @atoc/genenvs` if you call `renderEnv()` / `generateEnv()` from app runtime code). Once installed locally, run commands with `bunx genenvs <command>`; without a local install, pass `bunx -p @atoc/genenvs genenvs <command>`. *(Node.js is not supported as the CLI runtime.)*

### Without Bun (standalone binary for Linux & macOS)

Download `genenvs-linux-x64.tar.gz`, `genenvs-linux-arm64.tar.gz`, `genenvs-darwin-arm64.tar.gz`, or `genenvs-darwin-x64.tar.gz` from [GitHub Releases](https://github.com/pleclech/genenvs/releases) (with `SHA256SUMS.txt`), or build locally with `bun run build:binary`. Compiled binaries resolve `import ... from "@atoc/genenvs"` internally with no `node_modules` needed at runtime. See [Delivery Adapters (Dockerfile)](https://github.com/pleclech/genenvs/blob/main/docs/delivery-adapters.md#container-entrypoint-dockerfile) for a verified container example.

<details>
<summary>Alternative: install from the GitLab Package Registry</summary>

Add to `.npmrc`:

```ini
@atoc:registry=https://git-lab.atouchofcode.com/api/v4/projects/167/packages/npm/
```

</details>

## Quick Start

**How it works:**
1. **Schema**: Define expected types, defaults, and `secretEnv(...)` markers in `base.env.ts`.
2. **Environments**: Extend `baseEnv` per environment (`local.env.ts`, `prod.env.ts`) with only what changes.
3. **Config**: Bind export files via `makeConfig(...)`, then run `check`, `diff`, `generate`, or `exec`.

### Option A: Try the starter (`init`)

```bash
bun add -d @atoc/genenvs        # install once in your project (or run `bunx -p @atoc/genenvs genenvs <cmd>` without installing)

# Scaffold directly into ./envs (auto-discovered by genenvs without --cwd)
bunx genenvs init
bunx genenvs check
bunx genenvs generate local --dry-run
```

*(Prefer a custom folder? Run `bunx genenvs init my-envs` and pass `--cwd my-envs` to commands.)*

These commands create `envs/` (`base.env.ts`, `local.env.ts`, `prod.env.ts`, `README.md`) exporting `.env`, validate all 3 modules, and print a dry-run `.env` preview:

```text
Changed working directory to: .../envs
✓ base
✓ local
✓ prod
Checked 3 environments
```

```text
Changed working directory to: .../envs
generating env file: local → .../envs/.env
```

```ini
# file generated on: 2026-12-12T08:00:00.000Z - do not edit all modification will be lost !

# Generated by genenvs - edit the .env.ts files, not this .env file!
DEBUG=true
PORT=3000
# Database host
DATABASE_HOST="localhost"
DATABASE_PORT=5433
DATABASE_NAME="myapp"
```

Write `.env` to your **repo root**, write inside `envs/`, or inject variables straight into a process in memory:

```bash
# Write .env at the repo root (--out-dir resolves relative to your current directory)
bunx genenvs generate local --out-dir .

# Or write beside the module (envs/.env)
bunx genenvs generate local

# Or run without writing any .env file to disk:
bunx genenvs exec local -- printenv DATABASE_PORT
```

See [Secrets](#secrets) when you are ready to add your first secret.

### Key Conventions

- **Auto-discovery (`./envs`):** When `--cwd` (the directory containing your `*.env.ts` files) is omitted and `.` has no `*.env.ts` files, `genenvs` automatically loads `./envs/*.env.ts`. Examples in the docs assume `./envs`; pass `--cwd <dir>` only for custom locations.
- **File naming:** Name environments `<env>.env.ts` (each must `export const config`). Reserve `base.env.ts` for shared schemas/defaults (it must also `export const config` so `check` can validate it, and is skipped by `list` and `diff --all --disk`).
- **Nested defaults (`{}`):** Pass `{}` for nested objects whose fields all have defaults (e.g., `database: {}`) so ArkType populates them instead of reporting a missing key.
- **Output selection & targets (`keys`):** `keys` takes leading-dot schema paths (e.g., `keys: [".database"]`); only listed paths are emitted. `exec` and `kubernetes` read `file: ".env"` targets, while `generate` writes `.env`, `.yaml`/`.yml`, `.toml`, and `.js`/`.ts`.
- **Output paths (`--out-dir`, `--rebase`, `--flat`):** `dirs` in `makeConfig(...)` resolves relative to `--cwd` without `..` traversal. `--out-dir <path>` and `--rebase <path>` always resolve relative to your current directory (whether `./envs` is auto-discovered or `--cwd` is passed):
  - `--out-dir <path>`: preserves `dirs` directly under `<path>/<dirs>/<file>` with no `.envs/` wrapper (e.g. `genenvs generate prod --out-dir .` writes `apps/api/.env` and `apps/web/.env` from `./envs/prod.env.ts`).
  - `--rebase <path>`: writes files under `<path>/.envs/<dirs>/<file>`.
  - `--flat` *(with `--out-dir` or `--rebase`)*: strips subdirectories and writes `<path>/<file>` (e.g. `--rebase ./dist --flat` writes `./dist/.env`).
- **Custom types & serialization:** Built-in ArkType types (`"string.ip"`, `"string.uuid"`, `"Date"`) and custom `.narrow(...)` / `.pipe(...)` types work across all formats; custom JavaScript class instances (`URL`, `Map`, `Set`, or user classes) must be piped to primitives or plain objects before output (see [Custom Types & Serialization](https://github.com/pleclech/genenvs/blob/main/docs/api.md#custom-types--serialization)).

#### Env Helper Cheat Sheet

| Helper | Where to use | Evaluated | Secret / Redacted? |
| --- | --- | --- | --- |
| `envVar("VAR", fallback)` | Schema `.default(...)` in `base.env.ts` | Lazy (when `makeEnv()` runs) | No (public config) |
| `getEnvVar("VAR", fallback)` | Direct values in `<env>.env.ts` overrides | Immediate (at module import) | No (public config) |
| `secretEnv("VAR", desc?)` | Required secret string field in schema | Lazy (when `makeEnv()` runs) | Yes (`[REDACTED]`; requires `--allow-plaintext-secrets`) |
| `secretEnvVar("VAR")` | Custom schema `.default(...)` with `.configure({ secret: true, sourceEnv: "VAR" })` | Lazy (when `makeEnv()` runs) | Yes (when paired with `secret: true`) |

### Option B: Import existing `.env` files (`import`)

Convert existing `.env` or `.env.example` files into typed `base.env.ts` + `<env>.env.ts` modules (with automatic secret detection, never writing plaintext secrets into `*.env.ts`). Note that `import` writes to `--cwd` (default `.`), so pass `--cwd envs` to match `init`'s auto-discovered `./envs` layout:

```bash
# Single file (creates base.env.ts + local.env.ts)
bunx genenvs import .env --cwd envs

# Or multiple environments sharing one base schema
bunx genenvs import local=.env.local prod=.env.prod --cwd envs
```

Validate the generated modules right away with `bunx genenvs check`.

<details>
<summary><strong>Option C: Write a schema from scratch</strong></summary>

1. Define your base schema and export target in `base.env.ts`. `envVar(name, fallback)` returns a lazy default function evaluated when `makeEnv(...)` validates the schema, reading `process.env[name]` (coerced to string, number, or boolean) with a fallback instead of reading it at import time. `makeConfig` binds the output `file`, target `dirs`, and schema `keys`; fields outside `keys` (such as `env`) are still validated without being emitted:

```ts
import { envVar, makeConfig, makeEnv, type } from "@atoc/genenvs";

const DatabaseSchema = type({
  // envVar reads process.env.DB_HOST at runtime and falls back to "localhost"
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
  database: {}, // triggers nested defaults
});

// Note: `exec` and `kubernetes` read `.env` export targets; use `.yaml`/`.toml`/`.js`/`.ts` with `generate`
export const config = makeConfig(baseEnv, {
  file: "config.yaml",
  dirs: ["./config"],
  keys: [".database"], // type-checked dot-paths from the schema root
});
```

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

Produces `envs/config/config.yaml` (relative to `./envs`, or `config/config.yaml` if modules live at repo root):

```yaml
# file generated on: 2026-12-12T08:00:00.000Z - do not edit all modification will be lost !

database:
  # Database host
  host: "localhost"
  port: 5433
  name: "app"
```

</details>

### Recommended project scripts

Store your modules in `envs/` (auto-discovered from your repo root without `--cwd`) and wrap common commands in `package.json` scripts:

```json
{
  "scripts": {
    "env:check": "genenvs check",
    "env:diff": "genenvs diff local --disk --out-dir .",
    "env:generate": "genenvs generate local --out-dir .",
    "dev": "genenvs exec local -- bun run start"
  }
}
```

*(If your workflow gives each environment its own committed output path inside `envs/`, use `"env:diff": "genenvs diff --all --disk"` in CI; `init`'s starter files all write `.env`, so use `genenvs diff local --disk --out-dir .`.)*

## Secrets

> [!IMPORTANT]
> `genenvs` does **not** encrypt or store secrets. Marking a field as secret only tells `genenvs` to hide it as `[REDACTED]` in `check`, `diff`, `explain`, `docs`, `manifest`, and `--dry-run`, and to refuse plaintext output unless you pass `--allow-plaintext-secrets`. Keep real secrets in your environment/CI secret store, `sops` + `age`, or a password manager.

Use `secretEnv("VAR_NAME", "Optional description")` for a required secret string backed by `process.env[name]`, or `secretEnvVar("VAR_NAME")` inside `.default(...)` when composing custom schemas (shown below as a minimal standalone file; larger projects share `EnvSchema` from `base.env.ts` as in Option C):

```ts
// envs/prod.env.ts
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
  makeEnv(Schema, {
    env: "prod",
    db: { host: "10.0.1.10" },
    api: {}, // triggers nested defaults
  }),
  { project: "api", file: ".env", dirs: ["./api"], keys: [".env", ".db", ".api"] },
);
```

Validate schemas and inspect diffs **without** any secret values set:

```bash
bunx genenvs check

# Compare two environments (assumes stage.env.ts also exists in envs/)
bunx genenvs diff stage prod
```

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

At deploy time, `genenvs exec` reads `.env` targets from your schema and injects decrypted secrets into child process memory. Use a gitignored `--secrets-yaml` file locally, CI platform secret injection, or `sops` + `age` (see [Managing Secrets](https://github.com/pleclech/genenvs/blob/main/docs/secrets.md) for Vault, AWS, 1Password, Bitwarden, KeePassXC, and team overrides):

> [!TIP]
> Unlike `<env>` (which resolves `<cwd>/<env>.env.ts` by convention, e.g. `prod` → `envs/prod.env.ts`), `--secrets-yaml`, `--secrets-json`, and `--secrets-env` are **optional** and **never auto-discovered**: omit them to read `secretEnv(...)` from `process.env` (such as CI secrets or `sops exec-env`), or pass an explicit `<path|->` (file path or `-` for stdin; `.secrets.prod.yaml` below is just an example filename).
> Avoid typing production secret values inline on your shell command line (`DB_PASS="..."`), where they can be saved to shell history. Keys in `--secrets-yaml` / `--secrets-json` / `--secrets-env` must be **flat** `VAR_NAME: value` pairs matching `secretEnv("VAR_NAME")` (e.g. `DB_PASS`, not nested `db.pass`).

```yaml
# .secrets.prod.yaml (gitignored; flat KEY: value pairs)
DB_PASS: super-secret-prod-password
API_KEY: tok_live_123
```

```bash
# Run with a gitignored YAML secrets file loaded into memory
bunx genenvs exec prod --project api --secrets-yaml .secrets.prod.yaml --allow-plaintext-secrets -- bun run start

# Production with Git-tracked encrypted secrets via sops + age
sops exec-env envs/secrets.prod.enc.yaml 'bunx genenvs exec prod --project api --allow-plaintext-secrets -- bun run start'
```

> [!WARNING]
> If you write generated files containing secrets (`genenvs generate --allow-plaintext-secrets`), keep every generated output path in `.gitignore`. Always single-quote commands under `sops exec-env '...'`.

Both `--allow-plaintext-secrets` checks and `secretEnv()` variables stop with an error instead of leaking or writing empty values (see [Common Errors & Recovery](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#common-errors--recovery)):

```text
# Missing --allow-plaintext-secrets flag:
Error: prod: secret field <db.pass> requires an explicit rendering policy

# --allow-plaintext-secrets passed, but DB_PASS is unset or empty:
Error: prod: required secret environment variable <DB_PASS> for field <db.pass> is not set
```

## How It Compares

| Tool | Primary job | How `genenvs` differs |
| --- | --- | --- |
| **ArkEnv / T3 Env** | Runtime `process.env` validation inside JS/TS apps | `genenvs` runs at build/deploy time to **generate, diff, and check** config files (`.env`, YAML, TOML, JS/TS, Kubernetes manifests) for **any** language or stack. They pair well together. |
| **dotenvx** | Encrypting `.env` files and injecting them at runtime | `genenvs` adds typed ArkType schemas, environment inheritance, and multi-format output, while delegating encryption to standard tools (`sops`/`age`, CI, Vault). |
| **CUE / Dhall / Jsonnet** | Dedicated configuration languages with schema validation | `genenvs` uses plain **TypeScript + ArkType**: no new configuration language to learn, full IDE autocomplete, and built-in `[REDACTED]` secret redaction. |
| **Helm / Kustomize** | Kubernetes-specific templating and overlays | `genenvs` covers both Kubernetes (`ConfigMap` / `Secret` / `ExternalSecret` manifests) **and** non-Kubernetes targets (`.env`, YAML, TOML, process injection via `exec`) from one schema. |

## Multi-App Exports & Formats

### Sharing one schema across apps (`stripPrefix`)

When two apps use overlapping top-level keys (such as `database`), group them under a prefix in your shared schema and use `stripPrefix` to remove that prefix in each generated file. For example, `.api.database` becomes `database` in `api/db.yaml`:

```ts
export const config = makeConfig(
  env,
  {
    project: "api",
    file: "db.yaml",
    dirs: ["./api"],
    stripPrefix: ".api",
    keys: [".api.database", ".api.host"],
  },
  {
    project: "worker",
    file: "db.yaml",
    dirs: ["./worker"],
    stripPrefix: ".worker",
    keys: [".worker.database"],
  },
);
```

Produces `api/db.yaml` (and `worker/db.yaml` with `database: "worker_db"`):

```yaml
# file generated on: 2026-12-12T08:00:00.000Z - do not edit all modification will be lost !

database: "api_db"
host: "10.0.1.10"
```

### Supported Formats

#### File Targets (`makeConfig` / `genenvs generate`)

| Extension | Notes |
| --- | --- |
| `.env` | Flattens nested keys with `_`, uppercases names (plus optional `prefix`), JSON-encodes arrays/leaf objects, writes `null`/`undefined` as `null`, rejects colliding/invalid names; escapes `$` for Bun's `.env` loader (prefer `exec` for secrets containing both quotes and `$` with non-Bun parsers) |
| `.yaml` / `.yml` | Standards-compliant YAML |
| `.toml` | Standards-compliant TOML (rejects `null` and `undefined`, which TOML does not support) |
| `.js` / `.ts` | ES module default exports (`.ts` adds `as const`) |

#### Stdout Delivery Formats

| Command | Output |
| --- | --- |
| `genenvs kubernetes` | Multi-document Kubernetes `ConfigMap`, `Secret`, and/or `ExternalSecret` YAML stream on stdout *(reads `.env` export targets)* |
| `genenvs manifest` | Sorted `schemaVersion: 1` JSON artifact list on stdout *(use `manifest` or `docs --format json-schema` for JSON; `file: "config.json"` is not a file target)* |

Schema `.describe(...)` annotations are emitted as comments across all file formats; `--no-env-comments` omits generated timestamp headers across all formats and field comments in `.env` files.

### Path & Write Safety

- Outputs must stay inside the target directory (`--cwd`, `--out-dir <dir>`, or `--rebase <dir>` / `--flat`): no absolute paths or `..` traversal in `makeConfig(...)`, no symlinks along the destination path, duplicate destinations, unsafe JavaScript object keys such as `__proto__`, `constructor`, or `prototype`, or overwriting `.env.ts` source files.
- Real writes check every destination before modifying anything, stage through temporary files preserving existing file modes (or enforcing `0600` permissions on secret-bearing files), and roll back committed files if any write fails.

## CLI & Guides

| Stage | Commands |
| --- | --- |
| **Start & Discover** | [`init`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-init-dir) · [`import`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-import-file--namefile) (`--extract-secrets-yaml`) · [`list`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-list) |
| **Validate & Inspect** | [`check`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-check) · [`diff`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-diff) / [`diff --disk`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-diff-env---disk-and-genenvs-diff---all---disk) · [`explain`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-explain-env-key) · [`docs`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-docs-env) |
| **Generate & Run** | [`generate`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-generate-env) (`--dry-run`, `--watch`, `--out-dir`, `--rebase`, `--flat`, `--no-env-comments`) · [`exec`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-exec-env----command) |
| **Secrets & Delivery** | [`secrets`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-secrets-env) (`--verify`) · [`manifest`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-manifest-env) · [`kubernetes`](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#genenvs-kubernetes-env) (`ConfigMap` / `Secret` / `ExternalSecret`) |

Run `genenvs --help` (`-h`), `genenvs <command> --help` (or `genenvs help <command>`), or `genenvs --version` (`-v`) for inline usage. See the dedicated guides for complete examples, flags, and troubleshooting:

- [CLI Reference & Examples](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md): Workflow-ordered guide to all CLI commands, grouped flag tables, sample outputs, and [Common Errors & Recovery](https://github.com/pleclech/genenvs/blob/main/docs/cli-reference.md#common-errors--recovery).
- [Managing Secrets](https://github.com/pleclech/genenvs/blob/main/docs/secrets.md): How `secretEnv()` works, plain env/CI variables, `sops` + `age` encryption & key rotation, piping from Vault / AWS / 1Password / Bitwarden / KeePassXC, and `*.override.env.ts`.
- [Delivery Adapters](https://github.com/pleclech/genenvs/blob/main/docs/delivery-adapters.md): Production patterns for Docker/systemd (`exec`), Kubernetes (`ExternalSecret`, `kubeseal`, Kustomize, `kubectl`), Ansible RAM-backed extra-vars (`renderEnv` + `/dev/shm`), and static files (`generate`).
- [Programmatic API](https://github.com/pleclech/genenvs/blob/main/docs/api.md): TypeScript SDK (`makeEnv`, `makeConfig`, `envVar`, `secretEnv`, `renderEnv`, `generateEnv`, and `ExportConfig` options).

## Programmatic API

Embed `@atoc/genenvs` directly in TypeScript build scripts or custom exporters (`makeEnv`, `makeConfig`, `envVar`, `secretEnv`, `renderEnv`, `generateEnv`):

```ts
import { renderEnv } from "@atoc/genenvs";
import { config } from "./envs/prod.env";

const artifacts = renderEnv(config, {
  generatedAt: new Date(0),
  outputRoot: ".",
  secrets: "redact",
});
```

See the full SDK reference and `ExportConfig` table in [Programmatic API](https://github.com/pleclech/genenvs/blob/main/docs/api.md).

## Production Readiness Checklist

1. **Validate schemas without secrets:** `bunx genenvs check`
2. **Verify required secrets exist in CI or your deployment environment:** `bunx genenvs secrets prod --verify`
3. **Catch drift in committed outputs (if using `generate`):** `bunx genenvs diff local --disk --out-dir .` *(or `diff --all --disk` when each environment writes to its own path)*
4. **Deliver secrets in memory & keep generated files gitignored:** `bunx genenvs exec prod --project api --allow-plaintext-secrets -- ...`

## Development

```bash
bun run release:check
bun run build:binary   # compiles a standalone ./dist/genenvs executable
```

Runs frozen lockfile install, `tsc --noEmit`, Biome lint/format, `bun test`, bundle + `.d.ts` build, and packed-tarball smoke + consumer typecheck verification.

## License

[Apache-2.0](https://github.com/pleclech/genenvs/blob/main/LICENSE) · [Changelog](https://github.com/pleclech/genenvs/blob/main/CHANGELOG.md) · [GitHub](https://github.com/pleclech/genenvs) · [GitLab](https://git-lab.atouchofcode.com/pub/libs/genenvs)
