# Programmatic API

← [README](../README.md) · [CLI Reference](./cli-reference.md) · [Managing Secrets](./secrets.md) · [Delivery Adapters](./delivery-adapters.md) · **Programmatic API**

Use the `@atoc/genenvs` TypeScript SDK directly when embedding config rendering into build scripts, CI tooling, or custom exporters (see [Ansible RAM-backed extra-vars](./delivery-adapters.md#option-b-ram-backed-ansible-extra-vars-renderenv)).

Jump to: [Schemas](#schemas--environment-variables) · [Build & Render](#build-render--write) · [Examples & Errors](#examples) · [ExportConfig & Types](#exportconfig-options)

---

## Schemas & Environment Variables

| Helper | Where to use | Evaluated | Secret / Redacted? |
| --- | --- | --- | --- |
| `envVar("VAR", fallback)` | Schema `.default(...)` in `base.env.ts` | Lazy (when `makeEnv()` runs) | No (public config) |
| `getEnvVar("VAR", fallback)` | Direct values in `<env>.env.ts` overrides | Immediate (at module import) | No (public config) |
| `secretEnv("VAR", desc?)` | Required secret string field in schema | Lazy (when `makeEnv()` runs) | Yes (`[REDACTED]`; requires `secrets: "include"` or `allowPlaintextSecrets: true`) |
| `secretEnvVar("VAR")` | Custom schema `.default(...)` with `.configure({ secret: true, sourceEnv: "VAR" })` | Lazy (when `makeEnv()` runs) | Yes (when paired with `secret: true`) |

- `type`, `scope`, `ArkErrors`: Re-exported from `arktype`.
- `envVar(name, defaultValue)`: Returns a lazy default function evaluated when `makeEnv(...)` validates the schema (rather than at schema-definition time), reading `process.env[name]` coerced to `typeof defaultValue` (`string | number | boolean`). Throws on malformed numeric or boolean values when set.
- `getEnvVar(name, defaultValue)`: Reads and coerces `process.env[name]` immediately. Throws on malformed numeric or boolean values when set.
- `secretEnv(name, description?)`: Shorthand for `type("string").configure({ secret: true, sourceEnv: name, description }).default(secretEnvVar(name))`.
- `secretEnvVar(name)`: Returns a lazy default function evaluated when `makeEnv(...)` runs, reading a required secret environment variable (redacted when unset; throws on `secrets: "include"` if missing or empty).

> [!NOTE]
> **ArkType 3 rule:** Always call `.describe(...)` and `.configure(...)` **before** `.default(...)` when writing custom schema fields. ArkType 3 throws if `.configure(...)` is called after `.default(...)`.

### Custom Types & Serialization

- **Built-in ArkType types:** Standard ArkType keywords such as `"string.ip"`, `"string.ip.v4"`, `"string.uuid"`, `"string.email"`, `"string.url"`, and `"Date"` work directly across `.env`, YAML, TOML, and JS/TS (`Date` values serialize as ISO-8601 strings in `.env`).
- **Custom domain types:** Define types not built into ArkType with `.narrow(...)` for custom validation and `.pipe(...)` for parsing or normalization. Put `.describe(...)` before `.default(...)` or `.pipe(...)` so generated comments keep the description:

```ts
import { type } from "@atoc/genenvs";

const Cidr = type("string")
  .describe("VPC CIDR block")
  .narrow((value, ctx) => {
    const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(value);
    if (!match) return ctx.mustBe("an IPv4 CIDR block (e.g. 10.0.0.0/16)");
    const octetsValid = match[1].split(".").every((n) => Number(n) <= 255);
    const prefix = Number(match[2]);
    return (octetsValid && prefix <= 32) || ctx.mustBe("a valid IPv4 CIDR block");
  });

const DurationMs = type("/^\\d+(s|m|h)$/")
  .describe("Timeout duration in ms")
  .pipe((value) => {
    const amount = Number(value.slice(0, -1));
    const unit = value.slice(-1);
    const multiplier = unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
    return amount * multiplier;
  });
```

- **Serialization boundary (custom classes):** Output serializers support primitives (`string`, `number`, `boolean`), `Date`, plain objects, and arrays. Custom JavaScript class instances (`URL`, `Map`, `Set`, or user-defined classes) fail serialization (for example, TOML throws `Unsupported TOML value ...: object is not supported`) unless you convert them with `.pipe(...)` first:

```ts
const EndpointUrl = type("instanceof", URL).pipe((url) => url.toString());
```

- **Organizing custom types (works with the standalone binary):** For small setups, define custom types directly in `envs/base.env.ts` above `EnvSchema`. For larger projects, put shared types in a plain helper module such as `envs/types.ts` (do **not** name it `*.env.ts`, because `genenvs check` and `list` treat every `*.env.ts` file as an environment) and import them from `envs/base.env.ts`:

```text
envs/
  types.ts       # export const Cidr = ...; export const DurationMs = ...;
  base.env.ts    # import { Cidr, DurationMs } from "./types";
  local.env.ts
  prod.env.ts
```

The standalone `genenvs` binary embeds `"@atoc/genenvs"` and `"arktype"` and loads relative local `.ts` files plus standard JavaScript and `node:*` APIs with no `node_modules` needed. Avoid importing third-party npm packages inside `envs/types.ts` or `envs/base.env.ts` if you run with the standalone binary alone.

[↑ Back to top](#programmatic-api)

---

## Build, Render & Write

```ts
makeEnv<T extends Record<string, unknown>>(schema, values): Readonly<T & ExportEnvSchema>
makeEnv<T extends Record<string, unknown>>(schema, base, ...overrides): Readonly<T & ExportEnvSchema>
makeConfig<T extends ExportEnvSchema>(env: T, ...exports): ExportEnv<T>
renderEnv(config, options: RenderEnvOptions): readonly RenderedEnvFile[]
generateEnv(config, options: GenerateEnvOptions): Promise<void>
generateEnvByName(options: GenerateEnvByNameOptions): Promise<void>
```

- `makeEnv(schema, values)` / `makeEnv(schema, base, ...overrides)`: Validates an environment against an ArkType schema (optionally deep-merging partial overrides onto `base`) and attaches `ExportEnvSchema` (`Record<string, unknown> & { $schema }`), which is used by `makeConfig` and `genenvs docs --format json-schema`. Pass `{}` for nested objects whose fields all have defaults so ArkType fills them in.
- `makeConfig(env, ...exports)`: Binds export targets (deduplicating `file` and `files`) and returns `{ env, paths, withEnv }`; `withEnv` returns a new config without mutating the base.
- `renderEnv(config, options)`: Renders all configured files in memory without touching disk and returns `readonly RenderedEnvFile[]` (`{ path, content, project, format, hasSecrets?, variables? }`). Each entry in `variables` is a `RenderedEnvVariable` (`{ name, value, secret, sourceEnv?, description? }`).
- `generateEnv(config, options)`: Writes generated files for a `config` object with path validation, temp-file staging, and rollback on failure.
- `generateEnvByName(options)`: Loads `./<envName>.env.ts` from `options.cwd ?? process.cwd()` (unlike the CLI, does not auto-discover `./envs`) and calls `generateEnv(...)`.

### `RenderEnvOptions`

| Option | Type | Required | Description |
| --- | --- | :---: | --- |
| `generatedAt` | `Date` | Yes | Timestamp used in generated file headers (pass `new Date(0)` for deterministic output) |
| `outputRoot` | `string` | Yes | Root directory used to resolve and constrain every artifact `path` |
| `secrets?` | `SecretRenderPolicy` (`"error" \| "redact" \| "include"`) | No | How secret fields render (defaults to `"error"`) |
| `projects?` | `readonly string[]` | No | Filter output to matching project names |
| `flat?` | `boolean` | No | Place every artifact directly in `outputRoot` |
| `noEnvComments?` | `boolean` | No | Omit generated headers across formats and field comments in `.env` outputs |
| `fileIndent?` | `string` | No | Custom indentation used by JS/TS serializers |
| `sourceModulePath?` | `string` | No | Source `.env.ts` path protected against accidental overwrite |

### `GenerateEnvOptions`

| Option | Type | Required | Description |
| --- | --- | :---: | --- |
| `envName` | `string` | Yes | Environment label used in logs and error messages |
| `outputRoot` | `string` | Yes | Destination directory root (enforces path-safety checks) |
| `dryRun?` | `boolean` | No | Preview redacted output on stdout without writing files |
| `allowPlaintextSecrets?` | `boolean` | No | Permit writing `secret: true` fields (enforces `0600` file mode on secret files) |
| `projects?` | `readonly string[]` | No | Filter output to matching project names |
| `flat?` | `boolean` | No | Place every artifact directly in `outputRoot` |
| `noEnvComments?` | `boolean` | No | Omit generated headers across formats and `.env` field comments |
| `fileIndent?` | `string` | No | Custom indentation used by JS/TS serializers |
| `sourceModulePath?` | `string` | No | Source `.env.ts` path protected against accidental overwrite |
| `writer?` | `{ write(chunk: string): boolean \| number \| Promise<number> }` | No | Custom output writer for dry-run file contents |

### `GenerateEnvByNameOptions`

Accepts the same options as `GenerateEnvOptions` (except `fileIndent`, `sourceModulePath`, and `writer`), plus:

| Option | Type | Required | Description |
| --- | --- | :---: | --- |
| `cwd?` | `string` | No | Directory containing `./<envName>.env.ts` (defaults to `process.cwd()`; does not auto-discover `./envs`) |

<details>
<summary>Deprecated APIs (legacy compatibility)</summary>

- `config.setEnv(env)`: Deprecated in favor of immutable `config.withEnv(env)`.
- `generateEnv(...)` and `generateEnvByName(...)` positional argument overloads: Deprecated in favor of the options-object signature.

</details>

[↑ Back to top](#programmatic-api)

---

## Examples

### `renderEnv`

Renders an environment's exports (`makeConfig(...)`) in memory:

```ts
import { makeConfig, makeEnv, renderEnv, secretEnv, type } from "@atoc/genenvs";

const Schema = type({
  env: "string",
  db: { host: "string", pass: secretEnv("DB_PASS") },
  api: { key: secretEnv("API_KEY", "Upstream API key") },
});
const prodConfig = makeConfig(
  makeEnv(Schema, { env: "prod", db: { host: "10.0.1.10" }, api: {} }),
  { project: "api", file: ".env", dirs: ["./api"], keys: [".env", ".db", ".api"] },
);

const artifacts = renderEnv(prodConfig, {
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

### `generateEnvByName`

Loads `./envs/prod.env.ts` and writes its rendered files under `./dist`:

```ts
import { generateEnvByName } from "@atoc/genenvs";

await generateEnvByName({
  envName: "prod",
  cwd: "./envs",
  outputRoot: "./dist",
  flat: true,
  allowPlaintextSecrets: true,
});
```

[↑ Back to top](#programmatic-api)

---

## Error Handling

Both `makeEnv` (schema validation) and `renderEnv` / `generateEnv` (secret policy or missing env var) throw standard `Error` instances:

```ts
try {
  const artifacts = renderEnv(prodConfig, {
    generatedAt: new Date(0),
    outputRoot: ".",
    secrets: "include",
  });
} catch (error) {
  // e.g. "required secret environment variable <DB_PASS> for field <db.pass> is not set"
  // or ArkType validation failure from makeEnv(...)
  console.error(error instanceof Error ? error.message : String(error));
}
```

[↑ Back to top](#programmatic-api)

---

## `ExportConfig` Options

### Required Fields

| Field | Type | Description |
| --- | --- | --- |
| `file` | `string` | Primary relative output filename (determines serializer by extension: `.env`, `.yaml`/`.yml`, `.toml`, `.js`/`.ts`) |
| `dirs` | `string[]` | Relative output directories |
| `keys` | `DotPaths<T>[]` | Type-checked dot-notation paths to export (e.g., `[".database"]`) |

### Optional Fields

| Field | Type | Description |
| --- | --- | --- |
| `files?` | `string[]` | Additional filenames sharing the same export settings |
| `project?` | `string` | Project identifier for `--project` filtering (defaults to `"default"`) |
| `prefix?` | `string` | Prefix prepended to flattened `.env` variable names |
| `stripPrefix?` | `DotPaths<T>` | Leading dot-path stripped from keys so one schema serves multiple apps |
| `header?` | `string` | Comment header prepended to generated files |

[↑ Back to top](#programmatic-api)

---

## Utilities & Exported Types

- `VERSION` (`string`): Package CLI/SDK version string.
- `getSchemaDescriptions(schema): Record<string, { description: string; secret: boolean; sourceEnv?: string }>`: Extracts `.describe(...)` and secret metadata annotations keyed by dot-path from an ArkType schema.
- **Additional TypeScript types:** `RenderedEnvFile`, `RenderedEnvFormat`, `SecretRenderPolicy`, `RenderedEnvVariable`, `DotPaths`, `ExportEnv`, `ExportEnvSchema`, `DeepPartial`, `DeepPartialReadonly`, `PathsToStringProps`, `Prettify`.

<details>
<summary>Low-level path &amp; string helpers</summary>

- `minimizeKeys(keys)`: Removes redundant nested key paths already covered by a parent path.
- `sortObjectPaths(paths)`: Normalizes and orders dot-notation schema paths deterministically.
- `trimStart(value, char)` / `trimEnd(value, char)`: Strips leading or trailing delimiter characters from path segments.

</details>

[↑ Back to top](#programmatic-api)

---

**Next steps:** Browse all CLI commands in [CLI Reference & Examples](./cli-reference.md), troubleshoot errors in [Common Errors & Recovery](./cli-reference.md#common-errors--recovery), configure secrets in [Managing Secrets](./secrets.md), or wire deployments in [Delivery Adapters](./delivery-adapters.md).
