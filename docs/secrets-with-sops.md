# Secrets with `sops` + `age`

`@atoc/genenvs` intentionally does **not** encrypt or store secret values. Instead, you keep non-secret structure and validation in `*.env.ts` (committed to Git), store encrypted secrets alongside them in `sops` + `age`, and combine the two only at runtime in memory.

## 1. Generate an Age Key

Create your personal Age key once (default `sops` location):

```bash
mkdir -p ~/.config/sops/age
chmod 700 ~/.config/sops/age
age-keygen -o ~/.config/sops/age/keys.txt
chmod 600 ~/.config/sops/age/keys.txt
```

Print your public key (`age1...`) so it can be added to `.sops.yaml`:

```bash
age-keygen -y ~/.config/sops/age/keys.txt
```

Never commit `keys.txt`. Each developer, CI runner, or deploy host keeps its own private key and shares only its `age1...` public key.

## 2. Configure `.sops.yaml`

Place `.sops.yaml` in the same directory as your `*.env.ts` files (`envs/.sops.yaml`, for example):

```yaml
creation_rules:
  - path_regex: secrets\..*\.enc\.yaml$
    age: >-
      age1xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx,
      age1yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy
```

> **Tip:** Run `sops` commands from inside the directory containing `.sops.yaml` (e.g. `cd envs && sops ...`) so `sops` always resolves your team's recipient list.

## 3. Create Encrypted Secret Files

Create one encrypted YAML file per environment containing simple `KEY: value` pairs matching the `secretEnv("VAR_NAME")` names in your schema:

```bash
cd envs
sops secrets.stage.enc.yaml
sops secrets.prod.enc.yaml
```

Example decrypted contents inside the editor:

```yaml
DB_PASS: super-secret-stage-or-prod-password
API_KEY: another-secret-api-key
```

`sops` encrypts every value on save while keeping the key names readable in Git diffs.

Or migrate directly from an existing `.env.prod` without leaving extra plaintext copies on disk:

```bash
cd envs
bunx genenvs import prod=../.env.prod --extract-secrets-yaml - \
  | sops -e --input-type yaml --output-type yaml /dev/stdin > secrets.prod.enc.yaml
```

## 4. Reference Secrets in `*.env.ts`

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
  makeEnv(Schema, { env: "prod", db: { host: "10.0.1.10" }, api: {} }),
  { project: "api", file: ".env", dirs: ["./api"], keys: [".env", ".db", ".api"] },
);
```

## 5. Validate and Diff Without Decryption Keys

Everyday checks, CI linting, and diffs work **without** access to `~/.config/sops/age/keys.txt` and **never** expose secret values:

```bash
cd envs
bunx genenvs check --cwd .
bunx genenvs diff stage prod --cwd .
bunx genenvs diff prod --disk --cwd .
bunx genenvs docs prod --format env-example --cwd .
```

Example `genenvs check` output:

```text
✓ prod
✓ stage
Checked 2 environments
```

All `secretEnv()` and `secret: true` fields print as `[REDACTED]` in `diff` and `manifest`.

## 6. Decrypt in Memory Only When Deploying

Use `sops exec-env` so decrypted secrets exist only inside the child process environment (single-quote the inner command so your outer shell does not expand variables early):

```bash
cd envs

# Recommended: run process with secrets in RAM only (no .env file on disk)
sops exec-env secrets.prod.enc.yaml 'bunx genenvs exec prod --project api --allow-plaintext-secrets -- bun run start'

# Kubernetes GitOps ConfigMap (no decryption needed) + sealed Secret via kubeseal (see delivery-adapters.md)
bunx genenvs kubernetes prod --project api --only configmap --namespace prod > configmap.yaml
sops exec-env secrets.prod.enc.yaml 'bunx genenvs kubernetes prod --project api --only secret --namespace prod --allow-plaintext-secrets | kubeseal --format yaml > sealed-secret.yaml'

# Write generated files locally when required (keep output paths in .gitignore!)
sops exec-env secrets.prod.enc.yaml 'bunx genenvs generate prod --allow-plaintext-secrets'
```

If `DB_PASS` is missing or empty when `--allow-plaintext-secrets` is used, `genenvs` exits with code `1` instead of silently emitting an empty value:

```text
Error: prod: required secret environment variable <DB_PASS> for field <db.pass> is not set
```

## 7. Team Local Development (Shared Defaults + Personal Overrides)

Separate shared team local defaults from machine-specific overrides so every developer stays in sync without editing committed environment files for local quirks:

| Layer | Committed to Git? | Contents |
| --- | --- | --- |
| `base.env.ts` + `local.env.ts` | Yes | Schema, standard team local defaults, and `secretEnv(...)` bindings |
| `secrets.local.enc.yaml` | Yes (encrypted) | Shared local/dev secrets encrypted with `sops` + `age` |
| `*.override.env.ts` | No (`.gitignore`) | Machine-specific ports, paths, or personal overrides |

1. Add `*.override.env.ts` to `.gitignore`.
2. When a developer needs machine-specific values, inherit from `localEnv` in `envs/local.override.env.ts`:

```ts
// envs/local.override.env.ts (gitignored)
import { makeEnv } from "@atoc/genenvs";
import { EnvSchema, config as localConfig, localEnv } from "./local.env";

const myEnv = makeEnv(EnvSchema, localEnv, {
  database: { port: 5433 },
});

export const config = localConfig.withEnv(myEnv);
```

3. Use a single `package.json` script that defaults to `local` and honors `GENENVS_ENV=local.override`:

```json
{
  "scripts": {
    "dev": "sops -d envs/secrets.local.enc.yaml | bunx genenvs exec ${GENENVS_ENV:-local} --cwd envs --secrets-yaml - --allow-plaintext-secrets -- bun run start"
  }
}
```

## 8. Team Onboarding & Key Rotation

To grant a new teammate or CI runner access to existing secret files:

1. Append their `age1...` public key under `age:` in `.sops.yaml`.
2. Re-encrypt all secret files with an already-authorized key:

```bash
cd envs
sops updatekeys secrets.stage.enc.yaml
sops updatekeys secrets.prod.enc.yaml
```

To **revoke** a key, remove its `age1...` public key from `.sops.yaml`, run `sops updatekeys` as above, and rotate the secret values inside each `secrets.*.enc.yaml` via `sops secrets.<env>.enc.yaml`.
