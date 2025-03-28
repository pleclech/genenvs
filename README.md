# genenvs

A type-safe environment configuration generator built specifically for [Bun.js](https://bun.sh), helping you manage and generate environment configurations across different formats (`.env`, `.ts/.js`, `.yaml`, `.toml`).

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
    
    // Directories to generate in
    dirs: ["./config", "./app/config"],
    
    // What to export (using dot notation)
    keys: [".database", ".app.settings"],
    
    // Optional header for the generated file
    header: "# Generated configuration - DO NOT EDIT",
});
```

## CLI Usage

The CLI is implemented as a Bun script, ensuring fast execution:

```bash
# Make sure you're using Bun
bun genenvs help

# Generate configuration
bun genenvs generate <env-name>

# Options
bun genenvs generate dev --dry-run  # Preview changes
bun genenvs generate prod --cwd ./  # Change working directory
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

MIT 