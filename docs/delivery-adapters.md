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

`genenvs kubernetes` compiles and validates your typed schema into deterministic Kubernetes `ConfigMap` (`genenvs-<project>-<env>`) and `Secret` (`genenvs-<project>-<env>-secrets`) YAML manifests on stdout. Use `--only` and `--namespace` to match your cluster's secret model without ever storing plaintext secrets in Git:

### Pattern A: GitOps with External Secrets Operator / Vault / CSI (Recommended)

In GitOps clusters, keep secret values completely out of your config pipeline: `genenvs` emits only the `ConfigMap`, while `renderEnv()` provides `sourceEnv` metadata so you can generate a matching `ExternalSecret` resource pointing at your secret store.

1. Emit the clean `ConfigMap` (no decryption keys or `--allow-plaintext-secrets` needed, even when `secretEnv(...)` variables are unset):

```bash
bunx genenvs kubernetes prod --project api --only configmap --namespace prod
```

Output:

```yaml
apiVersion: "v1"
kind: "ConfigMap"
metadata:
  name: "genenvs-api-prod"
  namespace: "prod"
data:
  DB_HOST: "10.0.1.10"
  ENV: "prod"
```

2. Generate the matching `ExternalSecret` from `renderEnv(..., { secrets: "redact" })` using `variable.secret` and `variable.sourceEnv` (populated automatically by `secretEnv(name)` or `.configure({ secret: true, sourceEnv: name })`):

```ts
import { renderEnv } from "@atoc/genenvs";
import { config } from "./prod.env";

const artifacts = renderEnv(config, {
  generatedAt: new Date(0),
  outputRoot: "/virtual/output",
  projects: ["api"],
  secrets: "redact",
});

const secretVars = new Map(
  artifacts
    .flatMap((artifact) => artifact.variables ?? [])
    .filter(
      (variable): variable is typeof variable & { sourceEnv: string } =>
        variable.secret && Boolean(variable.sourceEnv),
    )
    .map((variable) => [variable.name, variable]),
);

const dataEntries = Array.from(secretVars.values()).map((variable) => ({
  secretKey: variable.name,
  remoteRef: { key: `prod/api/${variable.sourceEnv}` },
}));

const externalSecret = {
  apiVersion: "external-secrets.io/v1",
  kind: "ExternalSecret",
  metadata: { name: "genenvs-api-prod-secrets", namespace: "prod" },
  spec: {
    secretStoreRef: { name: "vault-backend", kind: "ClusterSecretStore" },
    target: { name: "genenvs-api-prod-secrets" },
    data: dataEntries,
  },
};

console.log(Bun.YAML.stringify(externalSecret, null, 2));
```

Output:

```yaml
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: genenvs-api-prod-secrets
  namespace: prod
spec:
  secretStoreRef:
    name: vault-backend
    kind: ClusterSecretStore
  target:
    name: genenvs-api-prod-secrets
  data:
    - secretKey: DB_PASS
      remoteRef:
        key: prod/api/DB_PASS
```

### Pattern B: GitOps with Sealed Secrets (`kubeseal`)

Split `ConfigMap` and `Secret` generation so `ConfigMap` never sees secrets and `Secret` pipes directly into `kubeseal` in memory without touching disk:

```bash
bunx genenvs kubernetes prod --project api --only configmap --namespace prod \
  > gitops/apps/api/configmap.yaml

sops exec-env secrets.prod.enc.yaml \
  'bunx genenvs kubernetes prod --project api --only secret --namespace prod --allow-plaintext-secrets | kubeseal --format yaml > gitops/apps/api/sealed-secret.yaml'
```

Inspect non-secret diffs across environments anytime with `bunx genenvs diff stage prod` before regenerating `configmap.yaml`.

### Pattern C: Kustomize (`configMapGenerator`)

If you already compose Kubernetes manifests with Kustomize, either commit the output of `--only configmap` directly as a manifest resource, or export non-secret keys to a `.env` file (`genenvs generate prod --project api-public --no-env-comments`) for `configMapGenerator` alongside cluster-managed secrets.

### Pattern D: Imperative CI (`kubectl apply -f -`)

For simple clusters without GitOps operators, decrypt secrets in memory inside a protected deploy job and stream both manifests directly to `kubectl` (never write plaintext `Secret` YAML to disk):

```bash
sops exec-env secrets.prod.enc.yaml \
  'bunx genenvs kubernetes prod --project api --namespace prod --allow-plaintext-secrets | kubectl apply -f -'
```

Combined stream (`--only all`, the default):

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
apiVersion: "v1"
kind: "Secret"
metadata:
  name: "genenvs-api-prod-secrets"
  namespace: "prod"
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
Changed working directory to: /path/to/project/envs
Output directory set to: /path/to/project/dist
generating env file: prod → /path/to/project/dist/.env
```

See [README.md](../README.md#path--write-safety) for path validation and rollback guarantees.
