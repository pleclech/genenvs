# genenvs

A type-safe environment configuration generator built specifically for [Bun.js](https://bun.sh), helping you manage and generate environment configurations across different formats (`.env`, `.ts/.js`, `.yaml`, `.toml`).

## Table of Contents

- [Why genenvs?](#why-genenvs)
- [Requirements](#requirements)
- [Features](#features)
- [Why Bun?](#why-bun)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Configuration Format](#configuration-format)
  - [Schema Definition](#schema-definition)
  - [Environment Configuration](#environment-configuration)
  - [Export Configuration](#export-configuration)
  - [Secrets with sops + age](#secrets-with-sops--age)
  - [Directory Structure](#directory-structure)
- [API Reference](#api-reference)
- [CLI Usage](#cli-usage)
  - [CLI Options](#cli-options)
  - [CLI Directory Handling](#cli-directory-handling)
- [Best Practices](#best-practices)
- [Troubleshooting](#troubleshooting)
  - [Common Issues](#common-issues)
  - [Performance Tips](#performance-tips)
- [License](#license)
- [Contact](#contact)

## Why genenvs?

Plain `.env` files, `dotenv`, and `direnv` manage flat key/value strings per directory, which breaks down quickly across multi-app stacks and multiple environments (`local`, `stage`, `prod`):

- **Single typed source of truth**: Validate ports, booleans, URLs, enums, and nested objects once with ArkType schemas and inheritance (`makeEnv(Schema, baseEnv, overrides)`).
- **Multi-format & multi-app**: Emit `.env`, `.yaml`, `.toml`, `.js`/`.ts`, Kubernetes `ConfigMap`/`Secret` YAML, or JSON manifests from the same config — even when different apps need different subsets or share top-level keys (`stripPrefix`).
- **Safe by default, composable with secret managers**: `genenvs` does not invent another encryption format. Keep encrypted values in `sops` + `age` (or CI/Vault), validate and diff safely with automatic `[REDACTED]` placeholders (`check`, `diff`, `manifest`), and inject plaintext only in memory when generating or executing protected targets (`--allow-plaintext-secrets`).

## Requirements

- [Bun.js](https://bun.sh) >= 1.3.0 (This package uses Bun-specific features)

## Features

- 🚀 **Bun Optimized**: Built specifically for Bun.js with native performance
- 🔒 **Type Safety**: Full TypeScript support with runtime validation using `arktype`
- 🔄 **Multiple Formats**: Generate configurations in `.env`, `.ts/.js`, `.yaml`, and `.toml` formats
- 🌳 **Hierarchical**: Support for nested configurations with dot notation
- 🔗 **Environment Variables**: Smart handling of environment variables with type conversion
- 🎯 **Selective Export**: Export only the configuration parts you need
- 🏗️ **Extensible**: Easy to extend and override configurations for different environments
- 📝 **Documentation Support**: Add descriptions to your configuration that get preserved in generated files
- 🕵️ **Secret-Aware Output**: Reject, redact, or explicitly include fields marked as secret

These utilities help ensure type safety when:
- Creating partial configurations
- Accessing nested configuration values
- Defining export paths for specific configuration sections

## Why Bun?

This package leverages Bun's unique features for better performance and developer experience:

- Uses Bun's native file operations for faster I/O
- Takes advantage of Bun's built-in TypeScript support
- Utilizes Bun's environment variable handling
- Benefits from Bun's fast startup times for CLI operations

## Installation

Install directly from npmjs.com using Bun:

```bash
# Using bun (recommended)
bun add @atoc/genenvs

# Note: This package requires Bun >= 1.3.0 and is not supported on Node.js
```

Alternatively, to install from the GitLab Package Registry, add to `.npmrc`:

```ini
@atoc:registry=https://git-lab.atouchofcode.com/api/v4/projects/167/packages/npm/
```

## Quick Start

1. Define your base environment configuration:

```typescript
// base.env.ts
import { envVar, makeConfig, makeEnv, type } from "@atoc/genenvs";

// Define your database schema
const DatabaseSchema = type({
    host: type("string").default(envVar("DB_HOST", "localhost")),
    port: type("number.integer").default(envVar("DB_PORT", 5432)),
    user: type("string").default(envVar("DB_USER", "postgres")),
});

// Define your complete environment schema
const EnvSchema = type({
    env: "string",
    database: DatabaseSchema,
});

// Create base environment
export const baseEnv = makeEnv(EnvSchema, {
    env: "base",
    database: {},  // Use all defaults
});

// Define how to export the configuration
export const config = makeConfig(baseEnv, {
    file: "config.yaml",
    dirs: ["./config"],
    keys: [".database"],  // Only export database config
});
```

2. Create environment-specific configurations:

```typescript
// local.env.ts
import { makeEnv } from "@atoc/genenvs";
import { baseEnv, EnvSchema, config as baseConfig } from "./base.env";

// Override only what's different
export const localEnv = makeEnv(EnvSchema, baseEnv, {
    env: "local",
    database: {
        port: 5433,  // Use a different port
    },
});

// Update config with local environment
baseConfig.setEnv(localEnv);
export const config = baseConfig;
```

3. Generate configurations:

```bash
# Generate local environment config
genenvs generate local

# Preview what would be generated
genenvs generate local --dry-run

# Generate in a specific directory
genenvs generate local --cwd ./my-project
```

## Configuration Format

### Schema Definition

Use `type` from `arktype` to define your configuration schema:

```typescript
import { envVar, secretEnv, type } from "@atoc/genenvs";

const AppSchema = type({
    // Simple types with defaults
    port: type("number.integer").default(3000),
    
    // Environment variable integration
    host: type("string").default(envVar("APP_HOST", "localhost")),
    
    // Enums
    mode: "('development'|'production')='development'",
    
    // Arrays
    cors: type("string[]").default(() => ["*"]),

    // Secret metadata controls rendering; it does not encrypt or store values.
    // Chain .configure() / .describe() before .default() (ArkType 3 .default() drops .configure()).
    apiToken: type("string").configure({ secret: true }),

    // Or bind a required secret directly from process.env (redacted in check/diff/manifest, fails closed on plaintext output when unset)
    dbPass: secretEnv("DB_PASS"),
});
```

### Environment Configuration

Create environment configurations using `makeEnv`:

```typescript
const devEnv = makeEnv(EnvSchema, baseEnv, {
    // Override only what's different from base
    database: {
        host: "dev-db.example.com",
    },
});
```

### Export Configuration

Control what and where to export using `makeConfig`:

```typescript
const config = makeConfig(env, {
    // Output file name
    file: "config.yaml",
    
    // Directories to generate in (relative to the env file location)
    dirs: ["./config", "./app/config"],
    
    // What to export (using dot notation)
    keys: [".database", ".app.settings"],
    
    // Optional header for the generated file
    header: "Generated configuration - DO NOT EDIT",
});

// Two projects with overlapping top-level keys (e.g. `database`) can share one schema via `stripPrefix`
const scoringConfig = makeConfig(env, {
    project: "scoring",
    file: "db.yaml",
    dirs: ["./config/scoring"],
    stripPrefix: ".scoring",
    keys: [".scoring.database", ".scoring.host"],
});
```

### Secrets with `sops` + `age`

Define non-secret defaults alongside `secretEnv("VAR_NAME")` fields so schemas validate without decrypting secrets, then inject decrypted secrets in memory only at deploy/generation time:

```typescript
// prod.env.ts
import { makeConfig, makeEnv, secretEnv, type } from "@atoc/genenvs";

const Schema = type({
    env: "string",
    dbHost: "string",
    dbPass: secretEnv("DB_PASS"),
});

export const config = makeConfig(
    makeEnv(Schema, { env: "prod", dbHost: "10.0.1.10" }),
    { file: ".env", dirs: ["./api"], keys: [".env", ".dbHost", ".dbPass"] },
);
```

Everyday checks and diffs never require decryption keys:

```bash
# Validates schemas and shows unified diffs with DB_PASS="[REDACTED]"
genenvs check
genenvs diff stage prod

# Injects decrypted secrets in memory only when generating files or JSON manifests
sops exec-env secrets.prod.enc.yaml 'genenvs generate prod --allow-plaintext-secrets'
sops exec-env secrets.prod.enc.yaml 'genenvs manifest prod --allow-plaintext-secrets'
```

### Directory Structure

By default, the CLI preserves your configuration's directory structure. All paths in `dirs` are relative to where your `.env.ts` files are located:

```
./
├── dev.env.ts           # Source configuration (defines dirs: ["./config"])
└── config/             # Generated files with structure preserved
    ├── api/
    │   ├── .env
    │   └── config.yaml
    └── web/
        ├── settings.env
        └── app.config.js
```

Using `--rebase` will output files to a different directory while preserving structure:

```
./
├── dev.env.ts          # Source configuration (defines dirs: ["./config"])
└── output/            # Rebased output directory
    └── .envs/
        ├── api/
        │   ├── .env
        │   └── config.yaml
        └── web/
            ├── settings.env
            └── app.config.js
```

Using `--rebase` with `--flat` will output all files directly in the target directory:

```
./
├── dev.env.ts          # Source configuration (directory structure ignored)
└── output/            # Rebased output directory
    ├── .env           # All files in root
    ├── config.yaml
    ├── settings.env
    └── app.config.js
```

> **Note**: `file` and `dirs` must be relative paths contained by the effective output root. Absolute paths, symbolic-link escapes, traversal outside that root, source-module overwrites, and duplicate destinations are rejected. `--rebase` writes preserved directory structures below `<path>/.envs`; `--flat` writes directly below `<path>` and therefore requires unique output basenames.

## API Reference

### Core Functions

- `makeEnv(schema, baseEnv?, overrides?)`: Creates an environment configuration object with type-safe validation
- `makeConfig(env, options)`: Defines how and where to export configuration files
- `renderEnv(config, options)`: Validates and renders ordered `{ path, content, project, format, variables? }` artifacts without writing files
- `type(definition)`: Defines schema types using arktype syntax (imported from `arktype`)
- `envVar(name, default?)`: References environment variables with optional defaults
- `secretEnvVar(name)`: References a required secret environment variable (redacted in previews/diff/check/manifest, fails closed on plaintext render when unset)
- `secretEnv(name)`: Shorthand ArkType schema field `type("string").configure({ secret: true }).default(secretEnvVar(name))`

Use `renderEnv` when another adapter will deliver the configuration, such as an
HTTP response, container integration, or deployment manifest:

```typescript
const artifacts = renderEnv(config, {
    generatedAt: new Date(),
    outputRoot: "/virtual/output",
    noEnvComments: true,
    secrets: "redact",
});

for (const artifact of artifacts) {
    console.log(artifact.project, artifact.format, artifact.path, artifact.content);
    if (artifact.format === "env") console.log(artifact.variables);
}
```

Rendering performs no filesystem writes. `generatedAt` is explicit so callers
can pass a fixed date when deterministic output is required. Secret rendering
defaults to `"error"`; callers must explicitly select `"redact"` or `"include"`.
The redaction marker is `[REDACTED]`.

### Export Options

- `file`: Output filename (e.g., "config.yaml")
- `dirs`: Array of directories to generate files in
- `keys`: Array of dot-notation keys to export (e.g., [".database"])
- `header`: Optional header comment for generated files
- `files`: Optional additional filenames using the same export settings
- `project`: Optional project name used by CLI filtering
- `prefix`: Optional prefix for flattened `.env` variable names
- `stripPrefix`: Optional dot-notation prefix stripped from exported keys (e.g. `".scoring"`) so a single schema can export multiple apps with overlapping top-level keys

Generated JavaScript and TypeScript are importable modules; TypeScript output uses a const assertion. YAML and TOML use standards-compliant syntax, and TOML rejects null or undefined values because TOML has no null type. Unsupported runtime values are rejected instead of being converted silently. In `.env` output, arrays and leaf objects use JSON text, nested objects are flattened, nullish values are represented as the string `null`, and colliding flattened variable names are rejected.

## CLI Usage

The CLI is implemented as a Bun script, ensuring fast execution:

```bash
# Show help
genenvs help

# List available projects
genenvs list

# Generate configuration
genenvs generate <env-name>

# Validate every environment without writing files
genenvs check

# Compare two environments with secrets redacted
genenvs diff local prod

# Print a deterministic, redacted JSON manifest for adapters
genenvs manifest prod

# Print a JSON manifest including plaintext secrets for protected delivery adapters
genenvs manifest prod --allow-plaintext-secrets

# Stream ConfigMap and Secret resources to Kubernetes
genenvs kubernetes prod --project api --allow-plaintext-secrets | kubectl apply -f -

# Run an application with generated variables and no env file
genenvs exec prod --project api --allow-plaintext-secrets -- bun run start

# Options
genenvs generate dev --dry-run             # Preview changes
genenvs generate prod --cwd ./             # Change working directory
genenvs generate dev --rebase ./output     # Generate below ./output/.envs
genenvs generate dev --rebase ./out --flat # Generate directly below ./out
genenvs generate dev --project api,web     # Generate only specific projects
genenvs generate dev --no-env-comments     # Generate without .env comments
genenvs generate prod --allow-plaintext-secrets # Explicitly write marked secrets
genenvs check --project api,web             # Validate selected projects in every environment
genenvs diff local prod --project api       # Compare one project
genenvs manifest prod --project api         # Export one project as redacted JSON
genenvs kubernetes prod --project api --allow-plaintext-secrets # Print Kubernetes YAML
genenvs exec prod --project api --allow-plaintext-secrets -- bun run start
```

### CLI Options

- `--dry-run`: Show what would be generated without writing files
- `--allow-plaintext-secrets`: Permit fields marked `secret: true` in generated or delivered output
- `--cwd <path>`: Change the working directory (default: current directory)
- `--rebase <path>`: Output directory for generated files (default: same as input)
- `--flat`: Generate all files in the root of the output directory (requires --rebase)
- `--project <name>`: Project name(s) to filter environment files (comma-separated for multiple)
- `--no-env-comments`: Generate .env files without comments or headers

`genenvs init --dry-run` reports the examples directory without creating it. Initialization fails without replacing anything when any destination file already exists.

`genenvs check` discovers every `*.env.ts` file in the working directory and
validates its schema, project selection, serializers, output paths, and existing
destination types. It prints environment names but never rendered values or
writes generated files. Errors thrown while importing an environment are
suppressed because module error messages may contain secrets.

Fields marked with `type(...).configure({ secret: true })` are redacted during
`--dry-run` and rejected during normal generation. Writing them requires
`--allow-plaintext-secrets`. This metadata is a disclosure policy, not
encryption or secret storage; keep source values in an external secret system or
encrypted file.

`genenvs diff <left> <right>` compares generated artifacts by relative output
path without writing them. Changed artifacts are printed as unified hunk diffs
(`@@ ... @@` with 3 lines of context) with secret fields replaced by `[REDACTED]`.
It exits with status 0 when the redacted outputs match and 1 when they differ.
Changes confined to secret values are intentionally hidden.

`genenvs manifest <env-name>` prints schema-versioned JSON containing the
environment name and its generated artifacts. Each artifact has a project,
normalized relative path, format, and content (redacted by default). Artifacts
are sorted by path, generated comments are omitted, and no files are written, so
the output can be piped into Docker, Ansible, Kubernetes, HTTP, or other delivery
adapters. When marked secrets are selected, `--allow-plaintext-secrets` is
required to include plaintext secret values in the manifest.

`genenvs kubernetes <env-name>` converts selected `.env` artifacts into one
`ConfigMap` per project and places marked secret variables in a separate
`Secret`. It writes a deterministic multi-document YAML stream to stdout and
does not write files. Kubernetes Secrets are not encrypted: when marked secrets
are selected, `--allow-plaintext-secrets` is required before their values can be
printed. Pipe the result directly to a protected deployment command rather than
storing it in source control.

`genenvs exec <env-name> [options] -- <command...>` starts a child process with
variables from the selected `.env` artifacts added to its environment. It does
not invoke a shell or write files, and it returns the child's exit status.
Marked secrets require `--allow-plaintext-secrets`. Conflicting variable names
across selected projects are rejected.

### CLI Directory Handling

By default, the CLI preserves your configuration's directory structure:

```
./
├── dev.env.ts           # Source configuration
└── config/             # Generated files with structure preserved
    ├── api/
    │   ├── .env
    │   └── config.yaml
    └── web/
        ├── settings.env
        └── app.config.js
```

Using `--rebase` will output files to a different directory while preserving structure:

```
./
├── dev.env.ts          # Source configuration
└── output/            # Rebased output directory
    └── .envs/
        ├── api/
        │   ├── .env
        │   └── config.yaml
        └── web/
            ├── settings.env
            └── app.config.js
```

Using `--rebase` with `--flat` will output all files directly in the target directory:

```
./
├── dev.env.ts          # Source configuration
└── output/            # Rebased output directory
    ├── .env           # All files in root
    ├── config.yaml
    ├── settings.env
    └── app.config.js
```

## Best Practices

1. **Bun Environment**
   - Use `bun` command to run the CLI
   - Take advantage of Bun's fast TypeScript compilation
   - Use Bun's environment variable features

2. **Base Configuration**
   - Keep common settings in base environment
   - Use environment variables for configurable values
   - Document default values

3. **Environment Overrides**
   - Only override what's different
   - Keep overrides minimal and focused
   - Use descriptive environment names

4. **File Organization**
   - Group related settings in schemas
   - Use meaningful file names
   - Keep one environment per file
   - Use `--rebase` to keep generated files separate from source
   - Use `--flat` with `--rebase` when you need all files in a single directory

5. **Type Safety**
   - Define strict types for all values
   - Use runtime validation
   - Let TypeScript help catch errors

6. **Secrets**
   - Mark secret schema fields with `configure({ secret: true })`, or use `secretEnv("VAR_NAME")` for required runtime secrets from `process.env`
   - Inject decrypted secrets only in memory at execution/generation time (e.g. `sops exec-env secrets.enc.yaml 'genenvs generate prod --allow-plaintext-secrets'`)
   - Review redacted output with `--dry-run`, `check`, `diff`, and `manifest`
   - Use `--allow-plaintext-secrets` only for an explicitly protected destination
   - Keep encryption keys and source secret values outside the repository

## Troubleshooting

### Common Issues

1. **Command Not Found**
   ```bash
   # Run the installed package binary
   bunx @atoc/genenvs help
   ```

2. **File Access Issues**
   - Ensure Bun has proper permissions
   - Check file paths are relative to the working directory
   - Use `--cwd` if running from a different directory

3. **Type Errors**
   - Verify export keys match paths in the declared schema
   - Ensure export filenames use one of the supported extensions
   - Run your project's normal TypeScript checker for configuration modules

### Performance Tips

- Use Bun's native TypeScript compilation
- Keep configuration files close to the project root
- Leverage Bun's caching mechanisms

## License 

See [LICENSE](./LICENSE) file for the complete terms.

## Development

```bash
bun install --frozen-lockfile
bun run test
bun run typecheck
bun run lint
bun run format
bun run build
bun run artifact:check
# Complete clean-install release gate:
bun run release:check
```

## Contact
twitter: @pleclech
