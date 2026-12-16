# CLI Reference & Examples

← [README](../README.md) · **CLI Reference** · [Managing Secrets](./secrets.md) · [Delivery Adapters](./delivery-adapters.md) · [Programmatic API](./api.md)

Every `genenvs` command and flag, organized in typical workflow order: scaffolding, validation, inspection, and deployment.

| Stage | Commands |
| --- | --- |
| [1. Start & Discover](#1-start--discover) | [`init`](#genenvs-init-dir) · [`import`](#genenvs-import-file--namefile) · [`list`](#genenvs-list) |
| [2. Validate & Inspect](#2-validate--inspect) | [`check`](#genenvs-check) · [`diff`](#genenvs-diff) · [`diff --disk`](#genenvs-diff-env---disk-and-genenvs-diff---all---disk) · [`explain`](#genenvs-explain-env-key) · [`docs`](#genenvs-docs-env) |
| [3. Generate & Run](#3-generate--run) | [`generate`](#genenvs-generate-env) · [`exec`](#genenvs-exec-env----command) |
| [4. Secrets & Delivery](#4-secrets--delivery) | [`secrets`](#genenvs-secrets-env) · [`manifest`](#genenvs-manifest-env) · [`kubernetes`](#genenvs-kubernetes-env) |

Jump to: [Global Options](#conventions--global-options) · [Options Index](#options-index) · [Common Errors](#common-errors--recovery)

---

## Conventions & Global Options

- **Syntax:** Options with values accept both `--flag value` and `--flag=value`.
- **Module discovery:** When `--cwd` is omitted and the current directory has no `*.env.ts` files, `genenvs` automatically checks `./envs` and uses it if `./envs/*.env.ts` exists. `base.env.ts` is reserved for shared schemas/defaults (it must still `export const config` so `genenvs check` can validate it). Examples below assume `./envs/*.env.ts`, so `--cwd` is omitted; pass `--cwd <path>` when your modules live elsewhere.
- **Output base directory (`--out-dir`, `--rebase`):** Both `--out-dir <path>` and `--rebase <path>` resolve relative to your current working directory (whether `./envs` is auto-discovered or `--cwd <dir>` is passed explicitly). Use `--out-dir <path>` to write `<path>/<dirs>/<file>` directly (useful for monorepos with `./envs`), `--rebase <path>` to write under `<path>/.envs/<dirs>/<file>`, or add `--flat` to write `<path>/<file>` directly.

| Exit Code | Meaning |
| --- | --- |
| `0` | Validation passed, `diff` found no differences/drift, or command succeeded |
| `1` | Validation, secret-policy, path-safety, or runtime error; `diff` / `diff --disk` detected differences or drift; or bare `genenvs` was invoked with no arguments |
| Child exit code | `genenvs exec` forwards `SIGINT`/`SIGTERM` and returns the child process's exit code |

| Flag | Applies To | Description |
| --- | --- | --- |
| `--cwd <path>` | All commands | Directory containing `*.env.ts` modules (default: `.`; auto-discovers `./envs` except for `init` and `import`) |
| `--project <name>` | All except `init`, `list`, `help`, `version` | Filter to project(s); comma-separated or repeatable (`import` accepts 1 project; rejected on `docs --format json-schema`) |
| `-v`, `--version` / `version` | Top-level | Print CLI version and exit |
| `-h`, `--help` / `help [command]` | Top-level / per-command | Show global usage or help for a specific command (`genenvs <command> --help`) |

---

## 1. Start & Discover

### `genenvs init [dir]`

**When to use it:** You are starting from scratch and want a working 4-file example setup (`base.env.ts`, `local.env.ts`, `prod.env.ts`, `README.md`). Pass `[dir]` to choose a custom folder (defaults to `envs`, which is auto-discovered without `--cwd`).

- **Flags:** `--dry-run`, `--cwd <path>`

```bash
# Preview what will be created without writing anything
bunx genenvs init --dry-run

# Create ./envs/ directly (auto-discovered by check/diff/generate/exec without --cwd)
bunx genenvs init

# Validate and preview the scaffolded example right away
bunx genenvs check
bunx genenvs generate local --dry-run

# Or scaffold into a custom folder (fails safely without overwriting if files exist)
bunx genenvs init my-envs
bunx genenvs check --cwd my-envs
```

Sample `genenvs init --dry-run` output:

```text
Would create genenvs examples in: /path/to/project/envs
  base.env.ts
  local.env.ts
  prod.env.ts
  README.md
```

Sample `genenvs init` output:

```text
📁 Created directory: /path/to/project/envs
📄 Created: /path/to/project/envs/base.env.ts
📄 Created: /path/to/project/envs/local.env.ts
📄 Created: /path/to/project/envs/prod.env.ts
📄 Created: /path/to/project/envs/README.md

✅ Successfully initialized genenvs examples!
```

---

### `genenvs import <file | name=file>...`

**When to use it:** You already have `.env` or `.env.example` files and want to convert them into typed `base.env.ts` + `<env>.env.ts` modules.

- Environment names are auto-derived from `.env.<name>` and `<name>.env` (e.g. `.env.prod` → `prod.env.ts`). Generic names (`.env`, `.env.example`, `.env.sample`, `.env.template`, or `base`) default to `local` (`local.env.ts`). Use `name=file` pairs to set custom environment names.
- Automatically detects secret-looking keys/values and emits `secretEnv(...)`. Detected plaintext secret values are **never** written into `*.env.ts`.
- With `--extract-secrets-yaml <path|->` (single input file only), writes detected secret key/value pairs to a YAML file with `0600` (owner-only) permissions, or streams pure YAML on stdout (`-`) so you can pipe straight into `sops`.
- Fails safely without overwriting if `base.env.ts` or any target `<env>.env.ts` already exists.
- **Flags:** `--dry-run`, `--extract-secrets-yaml <path|->`, `--cwd <path>`, `--project <name>` *(at most 1 project; `--cwd` defaults to `.`, so pass `--cwd envs` to match `init`'s auto-discovered `./envs` folder)*

> [!WARNING]
> Secret detection uses heuristic key/value matching (e.g. `PASSWORD`, `TOKEN`, `SECRET`, API key prefixes). Always review generated `*.env.ts` files before committing so custom-named secrets (such as `STRIPE_WHSEC` or `INTERNAL_SALT`) are converted to `secretEnv(...)`.

```bash
# Import a single .env.example into base.env.ts + local.env.ts
bunx genenvs import .env.example --cwd envs

# Import multiple environments sharing one base schema
bunx genenvs import local=.env.local prod=.env.prod --cwd envs --project api

# Preview without writing files
bunx genenvs import .env.prod --dry-run

# Import schema and pipe extracted secrets straight into sops (requires envs/.sops.yaml)
bunx genenvs import prod=.env.prod --cwd envs --extract-secrets-yaml - \
  | (cd envs && sops -e --filename-override secrets.prod.enc.yaml --input-type yaml --output-type yaml /dev/stdin > secrets.prod.enc.yaml)
```

Sample output (when secrets are detected; paths shortened for readability):

```text
Created: ./envs/base.env.ts
Created: ./envs/prod.env.ts

Detected 2 secret variable(s) mapped to secretEnv(...) without plaintext values:
  API_TOKEN, SIGNING_KEY
```

---

### `genenvs list`

**When to use it:** You want a quick inventory of all `<env>.env.ts` environments, their projects, output files, and selected keys (skips `base.env.ts`).

- **Flags:** `--cwd <path>`

```bash
bunx genenvs list
```

Output:

```text
Changed working directory to: /path/to/project/envs

Available projects:
------------------

api:
  local:
  - Files: .env
    Keys:  .env, .db, .api
  prod:
  - Files: .env
    Keys:  .env, .db, .api
```

[↑ Back to top](#cli-reference--examples)

---

## 2. Validate & Inspect

### `genenvs check`

**When to use it:** In local dev or CI to verify that every `*.env.ts` module loads, passes ArkType validation, has safe output paths, and serializes cleanly, **without** needing secret decryption keys.

- **Flags:** `--cwd <path>`, `--project <name>`

```bash
bunx genenvs check
bunx genenvs check --project api
bunx genenvs check --cwd packages/api/envs --project api
```

Output:

```text
Changed working directory to: /path/to/project/envs
✓ base
✓ local
✓ prod
Checked 3 environments
```

> [!TIP]
> `genenvs check` validates `base.env.ts` too when it exists in `--cwd` (requires `export const config`). To prevent leaking secret values into CI logs, `check` hides raw module-import error messages. Run `bun ./envs/<env>.env.ts` locally to inspect the full stack trace.

---

### `genenvs diff`

`diff` has two distinct modes: **comparing two `*.env.ts` environments against each other in memory** vs. **checking whether previously generated output files on disk have drifted from your `*.env.ts` definitions**:

| Command | Compares | Reads generated files on disk? | Typical use |
| --- | --- | --- | --- |
| `genenvs diff stage prod` | `stage.env.ts` vs `prod.env.ts` (rendered in memory) | No | Review config differences before deploying |
| `genenvs diff prod --disk` | Expected output from `prod.env.ts` vs existing files written by `generate` (e.g. `api/.env`) | Yes | Catch manual edits or stale generated files |
| `genenvs diff --all --disk` | Same `--disk` check across every `<env>.env.ts` | Yes | Fail CI if `*.env.ts` changed without re-running `generate` |

#### `genenvs diff <left> <right>`

**When to use it:** Before deploying, to compare two `*.env.ts` environments against each other in memory (e.g., `stage` vs `prod`). This mode never reads generated files on disk, and secrets are always shown as `[REDACTED]`. Exits `0` when identical, `1` when different.

- **Flags:** `--cwd <path>`, `--project <name>`

```bash
bunx genenvs diff stage prod
bunx genenvs diff stage prod --project api,worker
```

Output:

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

---

#### `genenvs diff <env> --disk` and `genenvs diff --all --disk`

**When to use it:** In CI or pre-commit checks, to compare what `<env>.env.ts` would render against the output files previously written by `genenvs generate` on disk (e.g. `api/.env` or `config.yaml`, ignoring generated timestamp headers). Exits `0` when in sync, `1` on drift or missing output files.

- Redacts `.env` secret keys read from disk before diffing (including removed/renamed disk keys matching secret heuristics); refuses secret-bearing non-`.env` files on disk (to check drift on other formats when secrets exist, filter non-secret targets with `--project <name>` or compare environments in memory with `genenvs diff <left> <right>`).
- `--all` checks every `<env>.env.ts` (automatically skipping `base.env.ts` and `*.override.env.ts`).
- **Flags:** `--disk`, `--all`, `--out-dir <path>`, `--rebase <path>`, `--flat`, `--no-env-comments`, `--cwd <path>`, `--project <name>`

```bash
# Check prod.env.ts against the files previously generated for prod
bunx genenvs diff prod --disk

# Check monorepo outputs generated from ./envs with --out-dir .
bunx genenvs diff prod --disk --out-dir .

# Check all environments in CI (e.g., if generated under ./dist with --flat)
bunx genenvs diff --all --disk --rebase ./dist --flat --no-env-comments
```

Sample drift output (for example, `prod.env.ts` sets `LOG_LEVEL="info"`, but `api/.env` on disk still has `LOG_LEVEL="debug"` because someone edited it manually or forgot to re-run `genenvs generate prod`):

```diff
--- disk:api/.env
+++ prod:api/.env
@@ -1,3 +1,3 @@
 ENV="prod"
-LOG_LEVEL="debug"
+LOG_LEVEL="info"
 DB_PASS="[REDACTED]"
```

---

### `genenvs explain <env> <key>`

**When to use it:** You want to know where an exported variable (`DB_HOST`) or schema dot-path (`.db.host`) comes from, which projects emit it, and whether a required secret environment variable is currently set, without printing secret values.

- **Flags:** `--secrets-yaml` / `--secrets-json` / `--secrets-env <path|->`, `--cwd <path>`, `--project <name>`

```bash
# Trace a rendered .env variable name
bunx genenvs explain prod DB_HOST

# Trace a schema dot-path (shows .env, YAML, TOML, and JS/TS targets together)
bunx genenvs explain prod .db.host

# Inspect a secret variable safely
bunx genenvs explain prod DB_PASS
```

Sample output for an environment variable (`DB_HOST`):

```text
Environment: prod
Query:       DB_HOST
Env var:     DB_HOST
Value:       10.0.1.10
Secret:      no
Description: Primary DB host
Schema path: db.host
Targets:
  - api: api/.env (env, schema: db.host)
```

For a secret variable (`DB_PASS`), `Value` prints `[REDACTED]` and `Source env` reports `DB_PASS (set)` or `DB_PASS (unset)`. Sample redacted output:

```text
Environment: prod
Query:       DB_PASS
Env var:     DB_PASS
Value:       [REDACTED]
Secret:      yes
Source env:  DB_PASS (set)
Schema path: db.pass
Targets:
  - api: api/.env (env, schema: db.pass)
```

Querying a schema dot-path (`.db.host`) lists non-`.env` targets as well (e.g. `  - worker: worker/worker.yaml (yaml)`).

---

### `genenvs docs <env>`

**When to use it:** You want generated documentation for onboarding, a `.env.example` template, or a JSON Schema for tooling.

- **Flags:** `--format <md|env-example|json-schema>`, `--cwd <path>`, `--project <name>` *(rejected with `json-schema`)*

| `--format` value | Output | Secret handling |
| --- | --- | --- |
| `md` *(default)* | Markdown table with defaults, source env, and descriptions *(reads `.env` targets)* | `[REDACTED]` |
| `env-example` | `.env.example` template with `# description` comments *(reads `.env` targets)* | Empty value (`API_KEY=`) + `# Secret (source: ...)` |
| `json-schema` | Sanitized JSON Schema from full ArkType schema (falls back to generic JSON Schema types for custom constraints; `--project` not allowed) | `writeOnly: true`, default omitted |

```bash
bunx genenvs docs prod
bunx genenvs docs prod --format env-example > .env.example
bunx genenvs docs prod --format json-schema > env.schema.json
```

Sample Markdown (`--format md`) output:

```markdown
| Project | Variable | Default / Example | Secret | Source Env | Description |
| --- | --- | --- | --- | --- | --- |
| api | `API_KEY` | [REDACTED] | yes | API_KEY | Upstream API key |
| api | `DB_HOST` | 10.0.1.10 | no |  | Primary DB host |
```

Sample `.env.example` (`--format env-example`) output:

```ini
# Upstream API key
# Secret (source: API_KEY)
API_KEY=
# Primary DB host
DB_HOST=10.0.1.10
DB_PORT=5432
```

[↑ Back to top](#cli-reference--examples)

---

## 3. Generate & Run

### `genenvs generate <env>`

**When to use it:** Your app or framework expects generated files on disk (`.env`, `.yaml`, `.toml`, `.js`/`.ts`). *(To emit JSON, use `genenvs manifest` or `genenvs docs --format json-schema`.)*

| Flag | Description |
| --- | --- |
| `--dry-run` | Preview rendered file contents on stdout without writing to disk (`[REDACTED]` for secrets) |
| `--watch` | Watch `*.env.ts` files and regenerate automatically on changes (cannot combine with stdin `--secrets-* -`) |
| `--out-dir <path>` | Resolve `<path>` relative to your current directory and write directly under `<path>/<dirs>/<file>` (no `.envs` prefix; mutually exclusive with `--rebase`) |
| `--rebase <path>` | Resolve `<path>` relative to your current directory and write under `<path>/.envs/<dirs>/<file>` |
| `--flat` | Write all files directly under `<path>/<file>` with no `.envs` or `dirs` subdirectories (requires `--out-dir` or `--rebase`; rejects duplicate destinations) |
| `--no-env-comments` | Omit generated timestamp headers across all formats and `.describe()` field comments in `.env` files |
| `--allow-plaintext-secrets` | Permit writing fields marked `secret: true` (enforces `0600` file mode on secret-bearing files) |

Also supports `--secrets-yaml`, `--secrets-json`, and `--secrets-env` (see [In-Memory Secret Loaders](#in-memory-secret-loaders---secrets-yaml---secrets-json---secrets-env)).

```bash
# Preview safely without touching disk
bunx genenvs generate prod --dry-run

# Watch mode during local development (load secrets from a file if needed, not stdin)
bunx genenvs generate local --watch

# Write ./apps/api/.env and ./apps/web/.env from ./envs/prod.env.ts (preserving dirs)
bunx genenvs generate prod --out-dir .

# Rebase into ./dist/.envs/<dirs>/<file> vs ./dist/<file> (--flat)
bunx genenvs generate prod --project api --rebase ./dist
bunx genenvs generate prod --project api --rebase ./dist --flat --no-env-comments

# Write files including decrypted secrets (enforces 0600 permissions; keep outputs in .gitignore!)
sops exec-env envs/secrets.prod.enc.yaml \
  'bunx genenvs generate prod --allow-plaintext-secrets'
```

Sample output (`--rebase ./dist --flat`):

```text
Changed working directory to: /path/to/project/envs
Output directory set to: /path/to/project/dist
generating env file: prod → /path/to/project/dist/.env
```

---

### `genenvs exec <env> -- <command...>`

**When to use it:** You want to run an app or script in any language (Go, Rust, Python, Node, Bun) with rendered `.env` variables injected directly into the child process's memory, without writing files to disk or using a shell wrapper.

```bash
# Local dev without secrets
bunx genenvs exec local --project api -- bun run dev

# Production / staging with decrypted secrets in RAM only (JS or Go/Rust/Python binary)
sops exec-env envs/secrets.prod.enc.yaml \
  'bunx genenvs exec prod --project api --allow-plaintext-secrets -- node dist/server.js'

# Using the standalone genenvs binary with a Go server (no Bun required on the host)
sops -d envs/secrets.prod.enc.yaml \
  | genenvs exec prod --project api --secrets-yaml - --allow-plaintext-secrets -- ./my-go-server
```

- Only injects variables from `.env` targets in `<env>.env.ts` (for apps that read `YAML`, `TOML`, or `JS/TS` config files instead of environment variables, use `genenvs generate` or `genenvs kubernetes`).
- Fails with exit code `1` if two selected projects define conflicting values for the same variable name.
- Forwards `SIGINT`/`SIGTERM` to the child process and returns the child's exit code.
- **Flags:** `--allow-plaintext-secrets`, `--secrets-yaml` / `--secrets-json` / `--secrets-env <path|->`, `--cwd <path>`, `--project <name>` (see [In-Memory Secret Loaders](#in-memory-secret-loaders---secrets-yaml---secrets-json---secrets-env))

[↑ Back to top](#cli-reference--examples)

---

## 4. Secrets & Delivery

### `genenvs secrets <env>`

**When to use it:** You want to list every secret required by an environment, or verify in CI/pre-deploy that every required secret is present and non-empty.

```bash
# List required secret fields, projects, and descriptions
bunx genenvs secrets prod

# Verify all required secrets are set and non-empty (exits 1 if any are missing)
bunx genenvs secrets prod --verify

# Verify against piped YAML secrets
sops -d envs/secrets.prod.enc.yaml | bunx genenvs secrets prod --secrets-yaml - --verify
```

- **Flags:** `--verify`, `--secrets-yaml` / `--secrets-json` / `--secrets-env <path|->`, `--cwd <path>`, `--project <name>`

Sample output (without `--verify`):

```text
API_KEY  (projects: api)  Upstream API key
DB_PASS  (projects: api)
```

Sample output (`--verify`):

```text
✓ API_KEY
✓ DB_PASS
```

When a required secret is missing, `--verify` exits with code `1` and marks missing keys:

```text
✓ API_KEY
✗ DB_PASS (missing)
```

---

### In-Memory Secret Loaders (`--secrets-yaml`, `--secrets-json`, `--secrets-env`)

**When to use them:** You want to feed decrypted key/value secrets into `generate`, `manifest`, `kubernetes`, `exec`, `secrets`, or `explain` from a file or stdin (`-`) without exporting them into your shell environment.

- Pass at most **one** of `--secrets-yaml`, `--secrets-json`, or `--secrets-env`.
- Prefer `--secrets-yaml` or `--secrets-json` (or `genenvs exec`) for secrets containing both quotes (`"`) and `$`, since `genenvs generate`'s `.env` quoting escapes `$` (`\$`) for Bun's `.env` loader and does not round-trip identically through standard dotenv parsers.
- See [Managing Secrets](./secrets.md) for copy-pasteable recipes with `sops`, Vault, AWS Secrets Manager, 1Password, Bitwarden, and KeePassXC.

---

### `genenvs manifest <env>`

**When to use it:** You are integrating `genenvs` into custom deployment scripts, Ansible, or CI pipelines and want a single deterministic JSON payload (`schemaVersion: 1`) on stdout.

- **Flags:** `--allow-plaintext-secrets`, `--secrets-yaml` / `--secrets-json` / `--secrets-env <path|->`, `--cwd <path>`, `--project <name>`

```bash
# Redacted JSON manifest (safe in CI logs/PR previews)
bunx genenvs manifest prod

# Plaintext manifest for downstream tooling
sops exec-env envs/secrets.prod.enc.yaml \
  'bunx genenvs manifest prod --allow-plaintext-secrets'
```

Sample redacted JSON output:

```json
{
  "schemaVersion": 1,
  "environment": "prod",
  "artifacts": [
    {
      "project": "api",
      "path": "api/.env",
      "format": "env",
      "content": "ENV=\"prod\"\nDB_HOST=\"10.0.1.10\"\nDB_PASS=\"[REDACTED]\"\n"
    }
  ]
}
```

See [Delivery Adapters](./delivery-adapters.md#3-ansible--custom-tooling-genenvs-manifest--renderenv) for Ansible RAM-backed usage.

---

### `genenvs kubernetes <env>`

**When to use it:** You deploy to Kubernetes and want deterministic `ConfigMap`, `Secret`, and/or `ExternalSecret` YAML manifests on stdout (serialized from `.env` export targets in `<env>.env.ts`).

**Which `--only` mode?**
- **GitOps + External Secrets Operator:** use `--only gitops` (`ConfigMap` + `ExternalSecret`, secret-free)
- **GitOps + `kubeseal`:** use `--only configmap` for Git + pipe `--only secret` into `kubeseal`
- **Direct `kubectl apply`:** keep default `--only all` (`ConfigMap` + `Secret`, piped to `kubectl apply -f -`)

```bash
# 1. Secret-free GitOps stream (ConfigMap + ExternalSecret together)
bunx genenvs kubernetes prod --project api --only gitops \
  --namespace prod --secret-store vault-backend --remote-key-prefix prod/api

# 2. Secret only piped into kubeseal (no plaintext Secret YAML on disk)
sops exec-env envs/secrets.prod.enc.yaml \
  'bunx genenvs kubernetes prod --project api --only secret --namespace prod --allow-plaintext-secrets | kubeseal --format yaml > sealed-secret.yaml'

# 3. Default (--only all): ConfigMap + Secret piped straight to kubectl
sops exec-env envs/secrets.prod.enc.yaml \
  'bunx genenvs kubernetes prod --project api --namespace prod --allow-plaintext-secrets | kubectl apply -f -'
```

Sample `--only gitops` output (`ConfigMap` + `ExternalSecret`, secret-free):

```yaml
apiVersion: "v1"
kind: "ConfigMap"
metadata:
  name: "genenvs-api-prod"
  namespace: "prod"
data:
  DB_HOST: "10.0.1.10"
  ENV: "prod"
---
apiVersion: "external-secrets.io/v1"
kind: "ExternalSecret"
metadata:
  name: "genenvs-api-prod-secrets"
  namespace: "prod"
spec:
  secretStoreRef:
    name: "vault-backend"
    kind: "ClusterSecretStore"
  target:
    name: "genenvs-api-prod-secrets"
  data:
    - secretKey: "DB_PASS"
      remoteRef:
        key: "prod/api/DB_PASS"
```

See [Delivery Adapters](./delivery-adapters.md#2-kubernetes-genenvs-kubernetes) for `--only configmap`, `--secret-store-kind SecretStore`, Kustomize, and `--only all` examples.

**Secret-free / GitOps `--only` modes** *(no `--allow-plaintext-secrets` needed)*:

| `--only` value | What it emits |
| --- | --- |
| `gitops` *(recommended for GitOps)* | `ConfigMap` + `ExternalSecret` together in one secret-free YAML stream |
| `configmap` | `ConfigMap` with non-secret keys only |
| `external-secret` | `ExternalSecret` (`external-secrets.io/v1`) referencing your secret store via `secretEnv()` metadata |

**Plaintext `--only` modes** *(requires `--allow-plaintext-secrets` when secrets exist)*:

| `--only` value | What it emits |
| --- | --- |
| `all` *(default)* | `ConfigMap` (`data`) + `Secret` (`stringData` with plaintext secret keys) |
| `secret` | `Secret` (`Opaque`) with secret keys only (useful for piping into `kubeseal`) |

| Additional Flag | Default | Description |
| --- | --- | --- |
| `--namespace <name>` | *(omitted)* | Sets `metadata.namespace` on generated resources |
| `--secret-store <name>` | `default` | Sets `spec.secretStoreRef.name` (only with `--only external-secret` or `gitops`) |
| `--secret-store-kind <kind>` | `ClusterSecretStore` | `ClusterSecretStore` or `SecretStore` (only with `--only external-secret` or `gitops`) |
| `--remote-key-prefix <prefix>` | `<env>/<project>` | Overrides `remoteRef.key` prefix (maps keys to `<prefix>/<VAR_NAME>`; only with `--only external-secret` or `gitops`) |

- **Flags:** `--only <mode>`, `--namespace <name>`, `--secret-store <name>`, `--secret-store-kind <kind>`, `--remote-key-prefix <prefix>`, `--allow-plaintext-secrets`, `--secrets-yaml` / `--secrets-json` / `--secrets-env <path|->`, `--cwd <path>`, `--project <name>`

[↑ Back to top](#cli-reference--examples)

---

## Options Index

| Flag | Commands | Summary |
| --- | --- | --- |
| `--all` | [`diff --disk`](#genenvs-diff-env---disk-and-genenvs-diff---all---disk) | Check every `<env>.env.ts` against disk (skips `base.env.ts` and `*.override.env.ts`) |
| `--allow-plaintext-secrets` | [`generate`](#genenvs-generate-env), [`manifest`](#genenvs-manifest-env), [`kubernetes`](#genenvs-kubernetes-env), [`exec`](#genenvs-exec-env----command) | Permit `secret: true` fields in rendered or delivered output |
| `--cwd <path>` | All commands | Directory containing `*.env.ts` modules (default: `.`; auto-discovers `./envs` except for `init` and `import`) |
| `--disk` | [`diff`](#genenvs-diff-env---disk-and-genenvs-diff---all---disk) | Compare rendered files against previously generated files on disk |
| `--dry-run` | [`generate`](#genenvs-generate-env), [`init`](#genenvs-init-dir), [`import`](#genenvs-import-file--namefile) | Preview rendered or scaffolded files without writing to disk |
| `--extract-secrets-yaml <path\|->` | [`import`](#genenvs-import-file--namefile) | Write detected secrets to a `0600` YAML file or stdout (`-`) during single-file `import` |
| `--flat` | [`generate`](#genenvs-generate-env), [`diff --disk`](#genenvs-diff-env---disk-and-genenvs-diff---all---disk) | Write/compare files directly under `--out-dir <path>` or `--rebase <path>` with no subdirectories |
| `--format <type>` | [`docs`](#genenvs-docs-env) | Output format: `md` *(default)*, `env-example`, or `json-schema` |
| `-h`, `--help` / `help [command]` | [Top-level](#conventions--global-options) | Show global usage or command-specific help (`genenvs <command> --help`) |
| `--namespace <name>` | [`kubernetes`](#genenvs-kubernetes-env) | Set `metadata.namespace` on generated resources |
| `--no-env-comments` | [`generate`](#genenvs-generate-env), [`diff --disk`](#genenvs-diff-env---disk-and-genenvs-diff---all---disk) | Omit generated timestamp headers across formats and `.env` field comments |
| `--only <mode>` | [`kubernetes`](#genenvs-kubernetes-env) | Emit `all` *(default)*, `configmap`, `secret`, `external-secret`, or `gitops` |
| `--out-dir <path>` | [`generate`](#genenvs-generate-env), [`diff --disk`](#genenvs-diff-env---disk-and-genenvs-diff---all---disk) | Write/compare outputs directly under `<path>/<dirs>/<file>` instead of `--cwd` |
| `--project <name>` | All except `init`, `list`, `help`, `version` | Filter to project(s) (`import` max 1; rejected on `docs --format json-schema`) |
| `--rebase <path>` | [`generate`](#genenvs-generate-env), [`diff --disk`](#genenvs-diff-env---disk-and-genenvs-diff---all---disk) | Write/compare outputs under `<path>/.envs` instead of `--cwd` |
| `--remote-key-prefix <prefix>` | [`kubernetes`](#genenvs-kubernetes-env) | `remoteRef.key` prefix, default `<env>/<project>` (only with `--only external-secret` or `gitops`) |
| `--secret-store <name>` | [`kubernetes`](#genenvs-kubernetes-env) | `spec.secretStoreRef.name`, default `default` (only with `--only external-secret` or `gitops`) |
| `--secret-store-kind <kind>` | [`kubernetes`](#genenvs-kubernetes-env) | `ClusterSecretStore` *(default)* or `SecretStore` (only with `--only external-secret` or `gitops`) |
| `--secrets-env <path\|->` | [`generate`](#genenvs-generate-env), [`manifest`](#genenvs-manifest-env), [`kubernetes`](#genenvs-kubernetes-env), [`exec`](#genenvs-exec-env----command), [`secrets`](#genenvs-secrets-env), [`explain`](#genenvs-explain-env-key) | Load key/value secrets from a `.env` file or stdin (`-`); mutually exclusive |
| `--secrets-json <path\|->` | [`generate`](#genenvs-generate-env), [`manifest`](#genenvs-manifest-env), [`kubernetes`](#genenvs-kubernetes-env), [`exec`](#genenvs-exec-env----command), [`secrets`](#genenvs-secrets-env), [`explain`](#genenvs-explain-env-key) | Load key/value secrets from a JSON file or stdin (`-`); mutually exclusive |
| `--secrets-yaml <path\|->` | [`generate`](#genenvs-generate-env), [`manifest`](#genenvs-manifest-env), [`kubernetes`](#genenvs-kubernetes-env), [`exec`](#genenvs-exec-env----command), [`secrets`](#genenvs-secrets-env), [`explain`](#genenvs-explain-env-key) | Load key/value secrets from a YAML file or stdin (`-`); mutually exclusive |
| `-v`, `--version` / `version` | [Top-level](#conventions--global-options) | Print CLI version and exit |
| `--verify` | [`secrets`](#genenvs-secrets-env) | Verify all required `secretEnv()` variables are set and non-empty |
| `--watch` | [`generate`](#genenvs-generate-env) | Watch `*.env.ts` files and regenerate on changes (cannot combine with stdin `--secrets-* -`) |

[↑ Back to top](#cli-reference--examples)

---

## Common Errors & Recovery

### Setup & Module Loading

| Error / Symptom | Why it happens | Fix |
| --- | --- | --- |
| `<env>: environment module could not be loaded` / `environment file not found` / `module must export 'config'` | `<env>.env.ts` is missing, didn't `export const config`, failed to import/validate (CLI hides raw traces to avoid leaking secrets in CI logs), or `--cwd` points to the wrong folder | Pass `--cwd <dir>` if modules are not in `./envs`, check `export const config`, and run `bun ./envs/<env>.env.ts` locally to inspect import/validation errors |
| ArkType schema validation error when running `bun ./envs/<env>.env.ts` or `makeEnv(...)` (e.g. `database.port must be a number`) | An override or `envVar()` / `process.env` value does not match your ArkType schema type | Fix the value in `<env>.env.ts` or check your shell's exported environment variable |
| `TypeError: ...configure is not a function` (calling `.configure(...)` after `.default(...)`) | ArkType 3 requires `.describe()`/`.configure()` before `.default()` | Move `.describe(...)` and `.configure(...)` before `.default(...)` |
| `bunx genenvs` fails in a fresh folder | `@atoc/genenvs` is scoped; `bunx genenvs` needs a local install first | Run `bun add -d @atoc/genenvs` first, or `bunx -p @atoc/genenvs genenvs <cmd>` |

### Secrets & Policy

| Error / Symptom | Why it happens | Fix |
| --- | --- | --- |
| `secret field <...> requires an explicit rendering policy` | Selected output includes `secret: true` fields without `--allow-plaintext-secrets` | Pass `--allow-plaintext-secrets` (or `--dry-run` to preview redacted) |
| `required secret environment variable <VAR> ... is not set` | Required `secretEnv("VAR")` is unset or empty | Export `VAR` or pass `--secrets-yaml` / `--secrets-json` / `--secrets-env` |
| `sops` fails to decrypt in CI (`key not found`) | CI runner lacks `SOPS_AGE_KEY` or `SOPS_AGE_KEY_FILE` | Store the CI runner's private key in CI secrets as `SOPS_AGE_KEY` |
| `--watch` + stdin / multiple `--secrets-*` rejected | Only one secret loader flag is allowed, and `--watch` cannot re-read stdin `-` | Pass a single file-backed `--secrets-* <path>` when using `--watch` |

### Generation & CI

| Error / Symptom | Why it happens | Fix |
| --- | --- | --- |
| `genenvs exec` / `kubernetes` / `docs` (`md` or `env-example`) fails or exports no variables | These commands only read `.env` export targets (`file: ".env"`), skipping `.yaml`/`.toml`/`.js`/`.ts` targets | Add a `file: ".env"` export target in `makeConfig(...)`, or use `genenvs generate` (or `docs --format json-schema`) |
| Path safety error (`..`, absolute path, symlink, or overwriting `.env.ts`) | Destination resolves outside the target root or targets a source/symlink path | Keep `dirs` and `file` relative inside the project root (or use `--out-dir <dir>` / `--rebase <dir>`) |
| `--flat can only be used with --out-dir or --rebase` | `--flat` requires an explicit `--out-dir <dir>` or `--rebase <dir>` target root | Pass `--rebase ./out --flat` or `--out-dir ./out --flat` |
| `diff --disk` refuses secret-bearing non-`.env` file | Disk drift checking only redacts secrets in `.env` files | Filter non-secret projects with `--project <name>`, or run in-memory `genenvs diff <left> <right>` |
| TOML rejects `null` / `undefined` | Standard TOML does not support null values | Use YAML/JSON or omit optional keys with ArkType defaults |
| Conflicting `.env` key or `exec` variable name | Two nested paths or selected projects map to the same `.env` variable name | Add `prefix` / `stripPrefix` on the export target, or filter with `--project` |
| `genenvs diff` exits `1` when outputs differ | `diff` uses standard diff exit semantics (`0` = identical, `1` = differences/drift) | Expected in CI drift checks (`diff --all --disk`); use exit `1` to fail PRs on drift |

[↑ Back to top](#cli-reference--examples)

---

**Next steps:** Set up encrypted or in-memory secrets in [Managing Secrets](./secrets.md), wire deployments in [Delivery Adapters](./delivery-adapters.md), or use the TypeScript SDK in [Programmatic API](./api.md).
