# Managing Secrets

← [README](../README.md) · [CLI Reference](./cli-reference.md) · **Managing Secrets** · [Delivery Adapters](./delivery-adapters.md) · [Programmatic API](./api.md)

`@atoc/genenvs` intentionally does **not** encrypt or store secret values. Instead, you mark sensitive fields in your TypeScript schema (`*.env.ts`) and keep real secret values in your environment, CI secret store, `sops` + `age`, or a password manager, combining the two only in memory when running or deploying.

## Choose Your Secrets Workflow

New to how secrets work in `genenvs`? Start with [1. 30-Second Overview](#1-how-secrets-work-in-genenvs-30-second-overview).

| Scenario | Approach | Section |
| --- | --- | --- |
| CI / platform secrets or local `.secrets.*` file | `process.env` or `--secrets-yaml` / `--secrets-json` / `--secrets-env` | [Section 2](#2-simplest-setup-environment-variables--ci-secrets-no-extra-tools) |
| Git-tracked encrypted secrets in repo | `sops` + `age` (`exec-env` or `sops -d`) | [Section 3](#3-git-tracked-encrypted-secrets-sops--age) |
| Cloud vault (Vault, AWS) or password manager (1Password, Bitwarden, KeePassXC) | Pipe decrypted payload over stdin (`--secrets-* -`) | [Section 4](#4-password-managers--cloud-secret-stores) |
| Personal machine overrides for local dev | Gitignored `*.override.env.ts` inheriting `localEnv` | [Section 5](#5-team-local-overrides-overrideenvts) |

---

## 1. How Secrets Work in `genenvs` (30-Second Overview)

1. Mark any secret field in your schema with `secretEnv("VAR_NAME", "Optional description")` (or `.configure({ secret: true })` for custom schemas).
2. `genenvs` automatically hides marked fields as `[REDACTED]` in `check`, `diff`, `explain`, `docs`, `manifest`, and `--dry-run`, so everyday validation never needs decryption keys.
3. Plaintext-emitting commands (`generate`, `exec`, and `kubernetes` with `--only all` or `--only secret`) **refuse** to emit secret fields unless you pass `--allow-plaintext-secrets` **and** every required secret is non-empty (`manifest` redacts by default and also requires `--allow-plaintext-secrets` for plaintext).

Minimal standalone example (larger projects share `EnvSchema` from `base.env.ts`, as in [Section 5](#5-team-local-overrides-overrideenvts)):

```ts
// envs/prod.env.ts
import { makeConfig, makeEnv, secretEnv, type } from "@atoc/genenvs";

export const EnvSchema = type({
  env: "string",
  db: {
    host: "string",
    port: type("number.integer").default(5432),
    pass: secretEnv("DB_PASS"),
  },
  api: {
    key: secretEnv("API_KEY", "Upstream API key"),
  },
});

export const prodEnv = makeEnv(EnvSchema, {
  env: "prod",
  db: { host: "10.0.1.10" },
  api: {}, // triggers nested defaults
});

export const config = makeConfig(
  prodEnv,
  { project: "api", file: ".env", dirs: ["./api"], keys: [".env", ".db", ".api"] },
);
```

Validate schemas, inspect diffs, and generate `.env.example` docs **without** any secret values set (`./envs` is auto-discovered without `--cwd`; pass `--cwd <dir>` only for custom locations):

```bash
bunx genenvs check
bunx genenvs docs prod --format env-example

# Optional once you also have local.env.ts or previously generated files on disk:
bunx genenvs diff local prod
bunx genenvs diff prod --disk
```

Example `genenvs check` output:

```text
Changed working directory to: /path/to/project/envs
✓ prod
Checked 1 environment
```

If a required secret is missing or empty when `--allow-plaintext-secrets` is passed, `genenvs` fails closed instead of silently writing an empty string:

```text
Error: prod: required secret environment variable <DB_PASS> for field <db.pass> is not set
```

> [!IMPORTANT]
> **Precedence & Redaction Rules:**
> - **Only marked secrets are redacted:** `envVar("DB_HOST", "localhost")` is treated as public configuration (never redacted). Only `secretEnv(...)` or `.configure({ secret: true })` triggers `[REDACTED]` and `--allow-plaintext-secrets` enforcement.
> - **Lookup order:** When `--secrets-yaml`, `--secrets-json`, or `--secrets-env` contains a key matching `sourceEnv`, that value overrides `process.env[name]`; otherwise `genenvs` reads `process.env[name]`.
> - **Custom validation on secrets:** Use `secretEnvVar("DB_URL")` when you need custom ArkType constraints beyond `type("string")`:
>
>   ```ts
>   url: type("string.url").configure({ secret: true, sourceEnv: "DB_URL" }).default(secretEnvVar("DB_URL")),
>   ```

[↑ Back to top](#managing-secrets)

---

## 2. Simplest Setup: Environment Variables & CI Secrets (No Extra Tools)

You do **not** need `sops` or any extra encryption tool to start using `secretEnv()`.

### Option A: Standard `process.env` / CI secrets

`secretEnv("DB_PASS")` reads `process.env.DB_PASS` by default. In CI, map secrets from your platform's secret store (`env:` in GitHub Actions, GitLab CI variables, Fly, or Docker).

> [!TIP]
> Avoid typing real production secrets directly on your local terminal command line (they can be saved to `~/.zsh_history` / `~/.bash_history`); use CI secret injection for `prod` or Option B (`--secrets-yaml`) locally.

```bash
# Quick local test (use CI secret injection or Option B for prod)
DB_PASS="local-dev-pass" API_KEY="tok_local_123" \
  bunx genenvs exec local --project api --allow-plaintext-secrets -- bun run start
```

### Option B: In-memory file or stdin (`--secrets-yaml`, `--secrets-json`, `--secrets-env`)

Pass a flat `KEY: value` map matching your `secretEnv("VAR_NAME")` names (e.g., `DB_PASS`, not schema dot-paths like `db.pass`) without polluting your outer shell environment. The three loader flags are mutually exclusive; pass at most one per invocation (prefer `--secrets-yaml` or `--secrets-json` if secret values contain both `"` and `$`, since generated `.env` files escape `$` for Bun's `.env` loader):

> [!NOTE]
> Unlike `<env>` (which always maps by convention to `<cwd>/<env>.env.ts`), secret files are **never auto-discovered**. All three `--secrets-*` flags are optional (omit them to use `process.env`), and when you pass one you must specify `<path|->` explicitly — `.secrets.local.yaml` and `.secrets.prod.env` below are just example filenames so `genenvs` never silently loads a stray file on disk.

```yaml
# .secrets.local.yaml (gitignored)
DB_PASS: super-secret-local-password
API_KEY: tok_local_123
```

```bash
# From a local gitignored YAML, JSON, or .env file (run from repo root)
bunx genenvs exec local --secrets-yaml .secrets.local.yaml --allow-plaintext-secrets -- bun run start
bunx genenvs generate prod --secrets-json /run/secrets/prod.json --allow-plaintext-secrets
bunx genenvs secrets prod --secrets-env .secrets.prod.env --verify
```

All three flags accept `-` to read from stdin in memory (see [Section 4](#4-password-managers--cloud-secret-stores) for piping from secret managers).

[↑ Back to top](#managing-secrets)

---

## 3. Git-Tracked Encrypted Secrets (`sops` + `age`)

To version-control encrypted secrets alongside your `*.env.ts` files in Git, pair `genenvs` with [`sops`](https://github.com/getsops/sops) + [`age`](https://github.com/FiloSottile/age). Requires `sops` and `age` installed locally.

### 3.1 Generate an Age Key

First verify both CLIs are installed (`sops --version && age --version`; install via `brew install sops age` or your OS package manager), then create your personal Age key once:

```bash
mkdir -p ~/.config/sops/age
chmod 700 ~/.config/sops/age
age-keygen -o ~/.config/sops/age/keys.txt
chmod 600 ~/.config/sops/age/keys.txt
```

> [!NOTE]
> On Linux, `sops` reads `~/.config/sops/age/keys.txt` by default. On macOS, `sops` defaults to `~/Library/Application Support/sops/age/keys.txt` unless you export `SOPS_AGE_KEY_FILE=~/.config/sops/age/keys.txt`.

Print your public key (`age1...`) so it can be added to `.sops.yaml`:

```bash
age-keygen -y ~/.config/sops/age/keys.txt
```

> [!WARNING]
> Never commit `keys.txt` to Git. Each developer, CI runner, or deploy host keeps its own private key and shares only its `age1...` public key. Back up `keys.txt` in your password manager (and optionally add a second recovery `age1...` public key to `.sops.yaml`) so a lost machine never locks you out.

### 3.2 Configure `.sops.yaml`

Place `.sops.yaml` in the same directory as your `*.env.ts` files (`envs/.sops.yaml`, for example):

```yaml
creation_rules:
  - path_regex: secrets\..*\.enc\.yaml$
    age: >-
      age1xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx,
      age1yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy
```

> [!TIP]
> Run `sops` inside a subshell in the directory containing `.sops.yaml` (e.g. `(cd envs && sops ...)`) so `sops` resolves your team's recipient list while keeping your shell at the repo root.

### 3.3 Create or Migrate Encrypted Secret Files

Create one encrypted YAML file per environment containing `KEY: value` pairs matching the `secretEnv("VAR_NAME")` names in your schema:

```bash
(cd envs && sops secrets.stage.enc.yaml && sops secrets.prod.enc.yaml)
```

Example decrypted contents inside the editor:

```yaml
DB_PASS: super-secret-stage-or-prod-password
API_KEY: another-secret-api-key
```

`sops` encrypts every value on save while keeping the key names readable in Git diffs. Saved `envs/secrets.prod.enc.yaml` looks like this (safe to commit to Git):

```yaml
DB_PASS: ENC[AES256_GCM,data:...,iv:...,tag:...,type:str]
API_KEY: ENC[AES256_GCM,data:...,iv:...,tag:...,type:str]
sops:
  age:
    - recipient: age1xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Or migrate directly from an existing `.env.prod` without leaving extra plaintext copies on disk:

```bash
bunx genenvs import prod=.env.prod --cwd envs --extract-secrets-yaml - \
  | (cd envs && sops -e --filename-override secrets.prod.enc.yaml --input-type yaml --output-type yaml /dev/stdin > secrets.prod.enc.yaml)

# Quick sanity check that decryption and required keys match before proceeding:
sops -d envs/secrets.prod.enc.yaml | bunx genenvs secrets prod --secrets-yaml - --verify
```

### 3.4 Decrypt in Memory Only When Deploying

Use `sops exec-env` (or `sops -d ... | genenvs ... --secrets-yaml -`) so decrypted secrets exist only in memory (see [Delivery Adapters](./delivery-adapters.md) for Kubernetes and Ansible details):

**Verify and run in memory** *(recommended: no `.env` file is written to disk; run from the repository root so `bun run start` finds `package.json`)*:

```bash
# 1. Verify decryption and check that every required secret exists (prints only ✓/✗, never values)
sops -d envs/secrets.prod.enc.yaml | bunx genenvs secrets prod --secrets-yaml - --verify

# 2. Run process with secrets in RAM only
sops exec-env envs/secrets.prod.enc.yaml 'bunx genenvs exec prod --project api --allow-plaintext-secrets -- bun run start'

# Or pipe decrypted YAML / dotenv directly into genenvs over stdin
sops -d envs/secrets.prod.enc.yaml \
  | bunx genenvs exec prod --secrets-yaml - --allow-plaintext-secrets -- bun run start
# (--output-type dotenv also converts secrets.prod.enc.yaml on the fly)
sops -d --output-type dotenv envs/secrets.prod.enc.yaml \
  | bunx genenvs exec prod --secrets-env - --allow-plaintext-secrets -- bun run start
```

**Write generated files locally** when your runtime requires `.env`/config files on disk (for Kubernetes `kubeseal` GitOps workflows, see [Delivery Adapters: Sealed Secrets](./delivery-adapters.md#pattern-b-gitops-with-sealed-secrets-kubeseal)):

```bash
sops exec-env envs/secrets.prod.enc.yaml 'bunx genenvs generate prod --allow-plaintext-secrets'
```

> [!WARNING]
> - Always **single-quote** the command passed to `sops exec-env '...'` so your outer shell does not expand variables before `sops` decrypts them.
> - Whenever you run `genenvs generate --allow-plaintext-secrets`, keep generated secret files, local overrides, and raw secret files out of Git (e.g. in `.gitignore`):
>
>   ```gitignore
>   *.override.env.ts
>   .secrets.*.yaml
>   .env
>   dist/
>   ```

**CI runners:** Store the CI runner's `age` private key in your CI secret store as `SOPS_AGE_KEY` (or point `SOPS_AGE_KEY_FILE` at a protected key file). `sops exec-env` and `sops -d` pick it up automatically without reading `~/.config/sops/age/keys.txt`.

### 3.5 Team Onboarding & Key Rotation

To grant a new teammate or CI runner access to existing secret files:

1. Append their `age1...` public key under `age:` in `.sops.yaml`.
2. Re-encrypt all secret files with an already-authorized key:

```bash
(cd envs && sops updatekeys secrets.stage.enc.yaml && sops updatekeys secrets.prod.enc.yaml)
```

To **revoke** a key, remove its `age1...` public key from `.sops.yaml`, run `sops updatekeys` as above, and rotate the secret values inside each `secrets.*.enc.yaml` via `sops secrets.<env>.enc.yaml`.

[↑ Back to top](#managing-secrets)

---

## 4. Password Managers & Cloud Secret Stores

Because `--secrets-json -`, `--secrets-yaml -`, and `--secrets-env -` read decrypted `KEY/value` payloads over stdin in memory, `genenvs` composes directly with any external secret manager without extra plugins or SDKs.

### Cloud Secret Stores (HashiCorp Vault & AWS Secrets Manager)

```bash
# Vault: requires VAULT_ADDR and VAULT_TOKEN (plus jq to extract .data.data)
vault kv get -format=json secret/prod/api | jq -c .data.data \
  | bunx genenvs exec prod --secrets-json - --allow-plaintext-secrets -- bun run start

# AWS: requires AWS credentials / IAM role (assumes a flat JSON object string)
aws secretsmanager get-secret-value --secret-id prod/api --query SecretString --output text \
  | bunx genenvs exec prod --secrets-json - --allow-plaintext-secrets -- bun run start
```

### 1Password (`op`) & Bitwarden (`bw`)

```ini
# secrets.prod.tpl (safe to commit; references vault items, no raw secrets)
DB_PASS=op://ProdVault/Database/password
API_KEY=op://ProdVault/Upstream/api_key
```

```bash
# 1Password: requires an active CLI session (`op signin`)
op inject -i secrets.prod.tpl \
  | bunx genenvs exec prod --secrets-env - --allow-plaintext-secrets -- bun run start

# Bitwarden: requires an unlocked session (`BW_SESSION`); note stores flat KEY: value YAML pairs
bw get notes "prod-api-secrets" \
  | bunx genenvs exec prod --secrets-yaml - --allow-plaintext-secrets -- bun run start
```

### KeePassXC (`keepassxc-cli`)

If a team prefers GUI or hardware-key secret management for local development:

1. Store an environment's `KEY: value` YAML pairs in a KeePassXC entry's **Notes** field (for example under `MyApp/local` or `MyApp/prod`). If you are migrating from an existing `.env`, run `bunx genenvs import .env --cwd envs --extract-secrets-yaml -` to produce ready-to-paste `KEY: value` YAML on stdout.
2. Pipe the entry into `genenvs` at runtime (`keepassxc-cli` prompts for your master password on `/dev/tty`, leaving stdout as clean YAML; add `-k /path/to/keyfile` or `--yubikey <slot>` when needed):

```bash
# In-memory runtime injection
keepassxc-cli show -a Notes -q vault.kdbx 'MyApp/local' \
  | bunx genenvs exec local --secrets-yaml - --allow-plaintext-secrets -- bun run start

# Or generate local files / verify all required secrets exist
keepassxc-cli show -a Notes -q vault.kdbx 'MyApp/local' \
  | bunx genenvs generate local --secrets-yaml - --allow-plaintext-secrets
keepassxc-cli show -a Notes -q vault.kdbx 'MyApp/prod' \
  | bunx genenvs secrets prod --secrets-yaml - --verify
```

For a single secret field, pass it via `process.env` directly:

```bash
DB_PASS="$(keepassxc-cli show -a Password -q vault.kdbx 'MyApp/DB')" \
  bunx genenvs exec local --allow-plaintext-secrets -- bun run start
```

[↑ Back to top](#managing-secrets)

---

## 5. Team Local Overrides (`*.override.env.ts`)

Separate shared team local defaults from machine-specific overrides so every developer stays in sync without editing committed environment files for local quirks:

| Layer | Committed to Git? | Contents |
| --- | --- | --- |
| `base.env.ts` + `local.env.ts` | Yes | Schema, standard team local defaults, and `secretEnv(...)` bindings |
| `secrets.local.enc.yaml` | Yes (encrypted) | Shared local/dev secrets encrypted with `sops` + `age` |
| `*.override.env.ts` | No (`.gitignore`) | Machine-specific ports, paths, or personal overrides |

1. Add `*.override.env.ts` to `.gitignore`.
2. When a developer needs machine-specific values, inherit from `localEnv` (defined in `envs/local.env.ts`) inside `envs/local.override.env.ts`:

```ts
// envs/local.override.env.ts (gitignored)
import { makeEnv } from "@atoc/genenvs";
import { EnvSchema } from "./base.env";
import { config as localConfig, localEnv } from "./local.env";

const myEnv = makeEnv(EnvSchema, localEnv, {
  db: { port: 5433 },
});

export const config = localConfig.withEnv(myEnv);
```

3. Add `package.json` scripts that default to `local` and honor `GENENVS_ENV=local.override` (POSIX shell: macOS, Linux, or Git Bash). `dev` reads local secrets from your shell environment (omit `--allow-plaintext-secrets` if `local.env.ts` has no secret fields), while `dev:sops` decrypts `envs/secrets.local.enc.yaml` in memory:

```json
{
  "scripts": {
    "dev": "bunx genenvs exec ${GENENVS_ENV:-local} --allow-plaintext-secrets -- bun run start",
    "dev:sops": "sops -d envs/secrets.local.enc.yaml | bunx genenvs exec ${GENENVS_ENV:-local} --secrets-yaml - --allow-plaintext-secrets -- bun run start"
  }
}
```

> [!NOTE]
> `genenvs diff --all --disk` automatically skips `base.env.ts` and `*.override.env.ts` so personal local overrides never break CI drift checks.

[↑ Back to top](#managing-secrets)

---

**Next steps:** Browse all flags in [CLI Reference & Examples](./cli-reference.md), troubleshoot errors in [Common Errors & Recovery](./cli-reference.md#common-errors--recovery), or deploy to Docker/Kubernetes/Ansible in [Delivery Adapters](./delivery-adapters.md).
