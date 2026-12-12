# Delivery Adapters

`@atoc/genenvs` separates schema definition (`*.env.ts`) from how configuration reaches your runtime targets. Choose the adapter that fits your deployment pipeline, preferring diskless delivery (`exec` or `kubernetes`) whenever possible.

## 1. Containers, systemd, and CI Scripts (`genenvs exec`)

Injects all `.env` variables from the selected `--project` directly into a child process environment without invoking a shell or writing any files to disk, and forwards the child's exit code:

```bash
sops exec-env secrets.prod.enc.yaml \
  'bunx genenvs exec prod --project api --allow-plaintext-secrets -- node dist/server.js'
```

- Fails with exit code `1` if two selected projects define conflicting values for the same variable name.
- Requires `--allow-plaintext-secrets` whenever any selected `.env` artifact includes `secret: true` or `secretEnv()` fields.

## 2. Kubernetes (`genenvs kubernetes`)

`genenvs kubernetes` compiles and validates your typed schema into a deterministic multi-document YAML stream with one `ConfigMap` (`genenvs-<project>-<env>`) for public variables and one `Secret` (`genenvs-<project>-<env>-secrets`) for marked secret variables — complementing cluster secret tools rather than replacing them:

- **GitOps (ArgoCD / Flux) with Sealed Secrets (`kubeseal`)**: Keep a single typed schema across local `.env` dev and K8s, inspect non-secret changes with `genenvs diff stage prod` before sealing, and have `genenvs` guarantee public keys stay in `ConfigMap` while secret keys go into `Secret` — then seal the generated `Secret` with `kubeseal` before committing manifests to your GitOps repo.
- **GitOps with External Secrets Operator (ESO) / Vault**: Export only your non-secret project/keys so `genenvs kubernetes` emits a clean `ConfigMap` (without `--allow-plaintext-secrets`), while ESO/Vault injects the `Secret` in-cluster.
- **Imperative CI / small clusters**: Pipe directly to `kubectl apply -f -` inside a protected deploy job (never commit plaintext `Secret` YAML to Git):

```bash
sops exec-env secrets.prod.enc.yaml \
  'bunx genenvs kubernetes prod --project api --allow-plaintext-secrets | kubectl apply -f -'
```

Example in-memory stream (piped directly to `kubeseal` or `kubectl` — never written to disk or committed):

```yaml
apiVersion: "v1"
kind: "ConfigMap"
metadata:
  name: "genenvs-api-prod"
data:
  DB_HOST: "10.0.1.10"
  ENV: "prod"
---
apiVersion: "v1"
kind: "Secret"
metadata:
  name: "genenvs-api-prod-secrets"
type: "Opaque"
stringData:
  DB_PASS: "<decrypted-in-memory-from-DB_PASS>"
```

## 3. Ansible & Custom Tooling (`genenvs manifest` / `renderEnv`)

### Option A: Pipe JSON via `genenvs manifest`

`genenvs manifest <env>` prints deterministic JSON (`schemaVersion: 1`) with all rendered files sorted by `path` (secrets redacted by default, or plaintext with `--allow-plaintext-secrets`):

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

### Option B: RAM-backed Ansible extra-vars (`renderEnv`)

For Ansible playbooks, write a small TypeScript exporter using `renderEnv` (with `secrets: "include"` and `generatedAt: new Date(0)` for idempotent `--check --diff` runs) and load its JSON output via a `0600` temp file in RAM (`/dev/shm`) that is removed on exit:

```ts
// envs/export-ansible.ts
import path from "node:path";
import { renderEnv } from "@atoc/genenvs";
import { config as prodConfig } from "./prod.env";

const artifacts = renderEnv(prodConfig, {
  generatedAt: new Date(0),
  outputRoot: "/virtual/output",
  noEnvComments: true,
  secrets: "include",
});

// Key by relative output path so multi-file projects (e.g. .env + db.yaml) never collide
console.log(
  JSON.stringify({
    genenvs: {
      prod: Object.fromEntries(
        artifacts.map((a) => [path.relative("/virtual/output", a.path), a.content]),
      ),
    },
  }),
);
```

JSON written into `${tmp_vars}` (and referenced in Ansible tasks via `{{ genenvs.prod['api/.env'] }}`):

```json
{"genenvs":{"prod":{"api/.env":"ENV=\"prod\"\nDB_HOST=\"10.0.1.10\"\nDB_PASS=\"<decrypted-in-memory-from-DB_PASS>\"\n"}}}
```

Invoke it from a wrapper script using `/dev/shm` (`0600`) and a `trap` so decrypted variables never touch persistent disk:

```bash
#!/usr/bin/env bash
set -euo pipefail

tmp_base="/tmp"
[ -d /dev/shm ] && [ -w /dev/shm ] && tmp_base="/dev/shm"
tmp_vars="$(umask 077 && mktemp "${tmp_base}/genenvs-ansible-XXXXXX.json")"
trap 'rm -f "${tmp_vars}"' EXIT INT TERM

sops exec-env envs/secrets.prod.enc.yaml 'bun run envs/export-ansible.ts' > "${tmp_vars}"
ansible-playbook -i inventory.yml playbook.yml -e "@${tmp_vars}" "$@"
```

## 4. Static Files (`genenvs generate`)

When your runtime expects generated files (`.env`, `.yaml`, `.toml`, `.js`/`.ts`), write them explicitly and keep generated directories in `.gitignore`:

```bash
# Write only non-secret frontend config (no sops key needed)
bunx genenvs generate prod --project web

# Write all configs including secrets into a clean output folder
sops exec-env envs/secrets.prod.enc.yaml \
  'bunx genenvs generate prod --cwd envs --rebase ./dist --flat --allow-plaintext-secrets'
```

Output:

```text
Output directory set to: /path/to/project/dist
generating env file: prod → /path/to/project/dist/.env
```

See [README.md](../README.md#path--write-safety) for path validation and rollback guarantees.
