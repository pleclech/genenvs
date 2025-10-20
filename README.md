# genenvs

A type-safe environment configuration generator built specifically for [Bun.js](https://bun.sh), helping you manage and generate environment configurations across different formats (`.env`, `.ts/.js`, `.yaml`, `.toml`).

## Table of Contents

- [Requirements](#requirements)
- [Features](#features)
- [Why Bun?](#why-bun)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Configuration Format](#configuration-format)
  - [Schema Definition](#schema-definition)
  - [Environment Configuration](#environment-configuration)
  - [Export Configuration](#export-configuration)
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

## Requirements

- [Bun.js](https://bun.sh) >= 1.0.0 (This package uses Bun-specific features)
- TypeScript >= 5.0.0 (for type safety features)

## Features

- 🚀 **Bun Optimized**: Built specifically for Bun.js with native performance
- 🔒 **Type Safety**: Full TypeScript support with runtime validation using `arktype`
- 🔄 **Multiple Formats**: Generate configurations in `.env`, `.ts/.js`, `.yaml`, and `.toml` formats
- 🌳 **Hierarchical**: Support for nested configurations with dot notation
- 🔗 **Environment Variables**: Smart handling of environment variables with type conversion
- 🎯 **Selective Export**: Export only the configuration parts you need
- 🏗️ **Extensible**: Easy to extend and override configurations for different environments
- 📝 **Documentation Support**: Add descriptions to your configuration that get preserved in generated files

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

First, add the registry configuration to your `package.json`:

```json
{
  "config": {
    "@atoc:registry": "https://git-lab.atouchofcode.com/api/v4/packages/npm/"
  }
}
```

Then install using bun:

```bash
# Using bun (recommended)
bun add genenvs

# Note: This package is designed for Bun.js and may not work with Node.js
```

## Quick Start

1. Define your base environment configuration:

```typescript
// base.env.ts
import { makeConfig, makeEnv, type, envVar } from "genenvs";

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
import { makeEnv } from "genenvs";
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
const AppSchema = type({
    // Simple types with defaults
    port: type("number.integer").default(3000),
    
    // Environment variable integration
    host: type("string").default(envVar("APP_HOST", "localhost")),
    
    // Enums
    mode: "('development'|'production')='development'",
    
    // Arrays
    cors: type("string[]").default(() => ["*"]),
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
    header: "# Generated configuration - DO NOT EDIT",
});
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
└── output/            # Rebased output directory (overrides the base path)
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

> **Note**: The `dirs` paths in your environment configuration files are always relative to where those files are located. Using `--rebase` changes the base output directory, but preserves the relative structure unless `--flat` is used.

## API Reference

### Core Functions

- `makeEnv(schema, baseEnv?, overrides?)`: Creates an environment configuration object with type-safe validation
- `makeConfig(env, options)`: Defines how and where to export configuration files
- `type(definition)`: Defines schema types using arktype syntax (imported from `arktype`)
- `envVar(name, default?)`: References environment variables with optional defaults

### Export Options

- `file`: Output filename (e.g., "config.yaml")
- `dirs`: Array of directories to generate files in
- `keys`: Array of dot-notation keys to export (e.g., [".database"])
- `header`: Optional header comment for generated files

## CLI Usage

The CLI is implemented as a Bun script, ensuring fast execution:

```bash
# Make sure you're using Bun
bun genenvs help

# Generate configuration
bun genenvs generate <env-name>

# Options
bun genenvs generate dev --dry-run            # Preview changes
bun genenvs generate prod --cwd ./            # Change working directory
bun genenvs generate dev --rebase ./output    # Generate files in output directory
bun genenvs generate dev --rebase ./out --flat # Generate all files in root of output directory
bun genenvs generate dev --project api,web    # Generate only specific projects
bun genenvs generate dev --no-env-comments    # Generate without comments in .env files
```

### CLI Options

- `--dry-run`: Show what would be generated without writing files
- `--cwd <path>`: Change the working directory (default: current directory)
- `--rebase <path>`: Output directory for generated files (default: same as input)
- `--flat`: Generate all files in the root of the output directory (requires --rebase)
- `--project <name>`: Project name(s) to filter environment files (comma-separated for multiple)
- `--no-env-comments`: Generate .env files without comments or headers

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

## Troubleshooting

### Common Issues

1. **Command Not Found**
   ```bash
   # Make sure to run with bun
   bun genenvs ...  # ✅ Correct
   genenvs ...      # ❌ Incorrect
   ```

2. **File Access Issues**
   - Ensure Bun has proper permissions
   - Check file paths are relative to the working directory
   - Use `--cwd` if running from a different directory

3. **Type Errors**
   - Make sure TypeScript version is >= 5.0.0
   - Check that `tsconfig.json` includes necessary paths
   - Verify Bun types are properly installed

### Performance Tips

- Use Bun's native TypeScript compilation
- Keep configuration files close to the project root
- Leverage Bun's caching mechanisms

## License 

See [LICENSE](./LICENSE) file for the complete terms.

## Contact
twitter: @pleclech