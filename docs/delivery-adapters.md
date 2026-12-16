# Delivery Adapters

← [README](../README.md) · [CLI Reference](./cli-reference.md) · [Managing Secrets](./secrets.md) · **Delivery Adapters** · [Programmatic API](./api.md)

`@atoc/genenvs` separates schema definition (`*.env.ts`) from how configuration reaches your runtime targets. Choose the adapter that fits your deployment pipeline, preferring in-memory or stdout delivery (`exec` or `kubernetes`) so secrets are not written to disk.

## Choose Your Delivery Adapter

| Target | Command | Writes to disk? | Best for |
| --- | --- | --- | --- |
| [App / Binary / Container](#1-processes-containers-and-ci-scripts-genenvs-exec) | `genenvs exec` | No (in-memory env) | Node, Bun, Go, Rust, Python, systemd, CI |
| [Kubernetes / GitOps](#2-kubernetes-genenvs-kubernetes) | `genenvs kubernetes` | Stdout YAML | `ConfigMap`, `Secret`, `ExternalSecret` (`--only gitops`) |
| [Ansible / Custom Pipeline](#3-ansible--custom-tooling-genenvs-manifest--renderenv) | `genenvs manifest` / `renderEnv` | No (JSON stdout or RAM-backed temp file) | Playbooks, custom deploy scripts |
| [Config-file-only Apps](#4-static-files-genenvs-generate) | `genenvs generate` | Yes | `.env`, `.yaml`, `.toml`, `.js`/`.ts` files on disk |

## 1. Processes, Containers, and CI Scripts (`genenvs exec`)

Injects all `.env` variables from the selected `--project` directly into any child process (Node, Bun, Go, Rust, Python, etc.) without invoking a shell or writing any files to disk, and forwards signals and the child's exit code:

```bash
sops exec-env envs/secrets.prod.enc.yaml \
  'bunx genenvs exec prod --project api --allow-plaintext-secrets -- node dist/server.js'

# Or with the standalone genenvs binary wrapping a Go/Rust/Python service (no Bun needed on the host)
sops -d envs/secrets.prod.enc.yaml \
  | genenvs exec prod --project api --secrets-yaml - --allow-plaintext-secrets -- ./my-go-server
```

- Only injects variables from `.env` targets in `<env>.env.ts` (for apps reading YAML/TOML config files instead of environment variables, use `generate` or `kubernetes`).
- Fails with exit code `1` if two selected projects define conflicting values for the same variable name.
- Requires `--allow-plaintext-secrets` whenever any selected `.env` artifact includes `secret: true` or `secretEnv()` fields.

### Container Entrypoint (`Dockerfile`)

```dockerfile
# Pin to a release tag from GitHub Releases
ARG GENENVS_VERSION=2.5.1
ARG TARGETARCH=amd64
# Download and verify the pinned standalone binary from GitHub Releases (supports amd64/arm64, no Bun needed)
RUN case "${TARGETARCH}" in amd64) arch="x64" ;; arm64) arch="arm64" ;; *) echo "Unsupported arch: ${TARGETARCH}" >&2; exit 1 ;; esac \
  && archive="genenvs-linux-${arch}.tar.gz" \
  && base_url="https://github.com/pleclech/genenvs/releases/download/v${GENENVS_VERSION}" \
  && curl -fsSLO "${base_url}/${archive}" \
  && curl -fsSLO "${base_url}/SHA256SUMS.txt" \
  && grep "${archive}" SHA256SUMS.txt | sha256sum -c - \
  && tar -xz -C /usr/local/bin -f "${archive}" genenvs \
  && rm -f "${archive}" SHA256SUMS.txt
COPY ./envs /app/envs
ENV GENENVS_ENV=prod
# /bin/sh expands $GENENVS_ENV while inner exec keeps genenvs as PID 1 for SIGTERM forwarding
ENTRYPOINT ["/bin/sh", "-c", "exec /usr/local/bin/genenvs exec \"$GENENVS_ENV\" --cwd /app/envs --project api --allow-plaintext-secrets -- /app/my-server \"$@\"", "--"]
```

Pass runtime secrets via your orchestrator or a gitignored `--env-file` (avoid putting prod secrets in shell history), and optionally pass `-e GENENVS_ENV=stage` to promote the same image across environments:

```bash
docker run --env-file .secrets.prod.env -e GENENVS_ENV=prod myapp
```

### `systemd` Service Unit

```ini
[Service]
WorkingDirectory=/srv/myapp
ExecStart=/usr/local/bin/genenvs exec prod --cwd /srv/myapp/envs --project api --secrets-yaml /run/myapp/secrets.prod.yaml --allow-plaintext-secrets -- /srv/myapp/server
```

Store `/run/myapp/secrets.prod.yaml` in RAM-backed `tmpfs` with `0600` permissions, or inject it with systemd's `LoadCredential=`.

### CI Deploy Step (GitHub Actions / GitLab CI)

```yaml
# Secrets come from the CI platform's encrypted secret store via process.env
- name: Run database migrations with validated prod config
  env:
    DB_PASS: ${{ secrets.PROD_DB_PASS }}
    API_KEY: ${{ secrets.PROD_API_KEY }}
  run: bunx genenvs exec prod --project api --allow-plaintext-secrets -- bun run db:migrate
```

[↑ Back to top](#delivery-adapters)

---

## 2. Kubernetes (`genenvs kubernetes`)

`genenvs kubernetes` compiles `.env` export targets from your typed schema into deterministic Kubernetes `ConfigMap` (`genenvs-<project>-<env>`), `Secret` (`genenvs-<project>-<env>-secrets`), and `ExternalSecret` YAML manifests on stdout. Use `--only` and `--namespace` to match your cluster's secret model without ever storing plaintext secrets in Git:

| Pattern | Cluster / Tooling | Emits Secrets to Git? |
| --- | --- | --- |
| [Pattern A: External Secrets Operator](#pattern-a-gitops-with-external-secrets-operator--vault--csi-recommended) | GitOps + External Secrets Operator / Vault / Secret Store CSI | No (`--only gitops` references external store) |
| [Pattern B: Sealed Secrets (`kubeseal`)](#pattern-b-gitops-with-sealed-secrets-kubeseal) | GitOps + Bitnami Sealed Secrets | No (pipes `--only secret` into `kubeseal`) |
| [Pattern C: Kustomize](#pattern-c-kustomize-configmapgenerator) | Kustomize `configMapGenerator` | No (exports non-secret project to `.env`) |
| [Pattern D: Direct CI Deploy (`kubectl apply`)](#pattern-d-direct-ci-deploy-kubectl-apply--f--) | Direct CI deploy without GitOps | No (pipes `--only all` to `kubectl`) |

### Pattern A: GitOps with External Secrets Operator / Vault / CSI (Recommended)

In GitOps clusters using [External Secrets Operator](https://external-secrets.io/) (or Vault / Secret Store CSI), keep secret values out of your config pipeline entirely. Use `--only gitops` to emit a `ConfigMap` and a matching `ExternalSecret` together from your schema's `secretEnv(...)` metadata (or split them with `--only configmap` and `--only external-secret`), with **no decryption keys** or `--allow-plaintext-secrets` needed. Customize store references with `--secret-store`, `--secret-store-kind` (`ClusterSecretStore` by default, or `SecretStore` for namespace-scoped stores), and optional `--remote-key-prefix` (defaults to `<env>/<project>`):

```bash
bunx genenvs kubernetes prod --project api --only gitops \
  --namespace prod --secret-store vault-backend --remote-key-prefix prod/api

# Or target a namespace-scoped SecretStore:
bunx genenvs kubernetes prod --project api --only external-secret \
  --namespace prod --secret-store vault-backend --secret-store-kind SecretStore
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

*(If you need custom `ExternalSecret` template fields or multiple stores per resource, `renderEnv(..., { secrets: "redact" })` also exposes `variable.secret` and `variable.sourceEnv` programmatically.)*

### Pattern B: GitOps with Sealed Secrets (`kubeseal`)

Split `ConfigMap` and `Secret` generation so `ConfigMap` never sees secrets and `Secret` pipes directly into [`kubeseal`](https://github.com/bitnami-labs/sealed-secrets) (Bitnami Sealed Secrets CLI) in memory without touching disk:

```bash
bunx genenvs kubernetes prod --project api --only configmap --namespace prod \
  > gitops/apps/api/configmap.yaml

sops exec-env envs/secrets.prod.enc.yaml \
  'bunx genenvs kubernetes prod --project api --only secret --namespace prod --allow-plaintext-secrets | kubeseal --format yaml > gitops/apps/api/sealed-secret.yaml'
```

Inspect non-secret diffs across environments anytime with `bunx genenvs diff stage prod` before regenerating `configmap.yaml`.

### Pattern C: Kustomize (`configMapGenerator`)

If you already compose Kubernetes manifests with Kustomize, either commit `--only configmap` as a manifest resource, or split non-secret keys into a separate `makeConfig` target (e.g. `project: "api-public"`, configured with `dirs: ["./api-public"]`) so `configMapGenerator` stays secret-free alongside cluster-managed secrets:

```bash
bunx genenvs generate prod --project api-public --no-env-comments
```

```yaml
# kustomization.yaml (auto-discovered ./envs writes under envs/api-public/.env)
configMapGenerator:
  - name: api-config
    envs:
      - envs/api-public/.env
```

### Pattern D: Direct CI Deploy (`kubectl apply -f -`)

For simple clusters without GitOps operators, decrypt secrets in memory inside a protected deploy job and stream both manifests directly to `kubectl` (never write plaintext `Secret` YAML to disk):

```bash
sops exec-env envs/secrets.prod.enc.yaml \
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

### Wiring into a `Deployment` (`envFrom`)

Mount both generated resources into your Pods without duplicating keys:

```yaml
spec:
  template:
    spec:
      containers:
        - name: api
          envFrom:
            - configMapRef:
                name: genenvs-api-prod
            - secretRef:
                name: genenvs-api-prod-secrets
```

[↑ Back to top](#delivery-adapters)

---

## 3. Ansible & Custom Tooling (`genenvs manifest` / `renderEnv`)

Pick **Option A** when scripts consume the standard `{ path, content }` artifact array directly from stdout, or **Option B** when Ansible playbooks want direct key lookup (`genenvs.prod['api/.env']`) and fixed timestamps (`generatedAt: new Date(0)`) so `ansible-playbook --check --diff` does not report timestamp changes on every run (see [Programmatic API](./api.md) for `renderEnv` details).

### Option A: Pipe JSON via `genenvs manifest`

`genenvs manifest <env>` prints deterministic JSON (`schemaVersion: 1`) with all rendered files sorted by `path` (secrets redacted by default, or plaintext with `--allow-plaintext-secrets`):

```bash
bunx genenvs manifest prod
sops exec-env envs/secrets.prod.enc.yaml 'bunx genenvs manifest prod --allow-plaintext-secrets'
```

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

For Ansible playbooks, write a small TypeScript exporter using `renderEnv` (with `secrets: "include"` and `generatedAt: new Date(0)` so `ansible-playbook --check --diff` does not report timestamp changes on every run) and load its JSON output via a `0600` temp file in RAM (`/dev/shm`) that is removed on exit:

```ts
// envs/export-ansible.ts
import path from "node:path";
import { renderEnv } from "@atoc/genenvs";
import { config as prodConfig } from "./prod.env";

const artifacts = renderEnv(prodConfig, {
  generatedAt: new Date(0),
  outputRoot: "/virtual/output", // virtual base path used to compute relative keys below; nothing is written to disk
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

Invoke it from a wrapper script using `/dev/shm` (`0600`) and a `trap` so decrypted variables never touch persistent disk (exits with an error if `/dev/shm` is unavailable; on macOS, mount a RAM disk or run Ansible via `genenvs exec` instead):

```bash
#!/usr/bin/env bash
set -euo pipefail

if [ ! -d /dev/shm ] || [ ! -w /dev/shm ]; then
  echo "Error: /dev/shm is not writable; refusing to write plaintext secrets to persistent disk" >&2
  exit 1
fi
tmp_vars="$(umask 077 && mktemp "/dev/shm/genenvs-ansible-XXXXXX.json")"
trap 'rm -f "${tmp_vars}"' EXIT INT TERM

sops exec-env envs/secrets.prod.enc.yaml 'bun run envs/export-ansible.ts' > "${tmp_vars}"
ansible-playbook -i inventory.yml playbook.yml -e "@${tmp_vars}" "$@"
```

[↑ Back to top](#delivery-adapters)

---

## 4. Static Files (`genenvs generate`)

When your runtime expects generated files (`.env`, `.yaml`, `.toml`, `.js`/`.ts`), write them explicitly and keep generated directories in `.gitignore`:

```bash
# Write only non-secret frontend config (no sops key needed)
bunx genenvs generate prod --project web

# Write under ./dist preserving configured dirs (--out-dir resolves relative to current directory)
bunx genenvs generate prod --out-dir ./dist

# Or write all files directly into ./dist without subdirectories (--rebase + --flat)
sops exec-env envs/secrets.prod.enc.yaml \
  'bunx genenvs generate prod --rebase ./dist --flat --allow-plaintext-secrets'
```

Output:

```text
Changed working directory to: /path/to/project/envs
Output directory set to: /path/to/project/dist
generating env file: prod → /path/to/project/dist/.env
```

See [README.md](../README.md#path--write-safety) for path validation and rollback guarantees.

[↑ Back to top](#delivery-adapters)

---

**Next steps:** See every flag in [CLI Reference & Examples](./cli-reference.md), troubleshoot errors in [Common Errors & Recovery](./cli-reference.md#common-errors--recovery), configure secret decryption in [Managing Secrets](./secrets.md), or use the SDK in [Programmatic API](./api.md).
