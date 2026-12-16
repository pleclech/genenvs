import type { ArkErrors } from "arktype";

declare module "arktype" {
  interface ArkEnv {
    meta(): {
      secret?: boolean;
      sourceEnv?: string;
    };
  }
}

/**
 * Utility type that flattens an object type by removing intersection types
 * @template T - The type to prettify
 */
export type Prettify<T> = {
  [K in keyof T]: T[K];
} & {};

/**
 * Makes all properties in an object type optional recursively
 * @template T - The type to make partially optional
 */
export type DeepPartial<T> = {
  [P in keyof T]?: T[P] extends
    | Date
    | readonly unknown[]
    | ((...args: never[]) => unknown)
    ? T[P]
    : T[P] extends object
      ? DeepPartial<T[P]>
      : T[P];
};

/**
 * Makes all properties in an object type optional and readonly recursively
 * @template T - The type to make partially optional and readonly
 */
export type DeepPartialReadonly<T> = Readonly<{
  [P in keyof T]?: T[P] extends
    | Date
    | readonly unknown[]
    | ((...args: never[]) => unknown)
    ? T[P]
    : T[P] extends object
      ? DeepPartial<T[P]>
      : T[P];
}>;

// Get all valid paths from an object type
export type PathsToStringProps<
  T,
  K extends keyof T = keyof T,
> = K extends keyof T
  ? T[K] extends object
    ? T[K] extends unknown[] | Date
      ? K
      : K | `${K & string}.${PathsToStringProps<T[K], keyof T[K] & string>}`
    : K
  : never;

// Add leading dot and ensure paths are from actual properties
export type DotPaths<T> = `.${PathsToStringProps<T> & string}`;

/**
 * Configuration for exporting environment variables to files
 * @template T - String literal type representing valid dot-notation paths
 */
export type ExportConfig<T extends string> = {
  /** Project name */
  project?: string;
  /** Target filename to write to */
  file: string;
  /** List of other files to write to */
  files?: string[];
  /** List of directories where the file should be created */
  dirs: string[];
  /** List of environment variable keys to export */
  keys: T[];
  /** Optional header text to include in the generated file */
  header?: string;
  /** Optional prefix for environment variables */
  prefix?: string;
  /** Optional dot-notation prefix to strip from exported keys in generated output */
  stripPrefix?: T;
};

export type Field = {
  key: string;
  value?: unknown;
};

export type SchemaNode = {
  meta?:
    | string
    | { description?: string; secret?: boolean; sourceEnv?: string };
  optional?: Field[];
  required?: Field[];
  [key: string]: unknown;
};

export type ExportEnvSchema = Record<string, unknown> & {
  $schema: {
    json?: SchemaNode;
    configure?: () => { json: SchemaNode };
    toJsonSchema?: (options?: {
      fallback?: (ctx: {
        base: Record<string, unknown>;
      }) => Record<string, unknown>;
    }) => Record<string, unknown>;
  };
};

/**
 * Environment configuration object with methods to manage and export env vars
 * @template T - Type of the environment object
 */
export type ExportEnv<T extends ExportEnvSchema> = {
  /** The environment object containing all variables */
  env: T;
  /** List of export configurations */
  paths: Prettify<ExportConfig<DotPaths<T>>>[];
  /** Returns a new ExportEnv bound to the provided environment object */
  withEnv: (env: T) => Prettify<ExportEnv<T>>;
  /** @deprecated Use withEnv(env) instead to avoid mutating shared baseConfig instances */
  setEnv: (env: T) => void;
};

export interface Writer {
  write(chunk: string): boolean | number | Promise<number>;
}

/** An environment artifact rendered in memory without filesystem writes. */
export type RenderedEnvFile = Readonly<{
  path: string;
  content: string;
  project: string;
  format: RenderedEnvFormat;
  hasSecrets?: boolean;
  variables?: readonly RenderedEnvVariable[];
}>;

/** Output formats supported by in-memory rendering. */
export type RenderedEnvFormat = "env" | "js" | "ts" | "yaml" | "toml";

/** A flattened variable exposed by an ENV artifact. */
export type RenderedEnvVariable = Readonly<{
  name: string;
  value: string;
  secret: boolean;
  sourceEnv?: string;
  description?: string;
}>;

/** Controls how fields marked as secrets may appear in rendered output. */
export type SecretRenderPolicy = "error" | "redact" | "include";

export type RenderEnvOptions = Readonly<{
  /** Time included in generated file headers. Pass a fixed value for deterministic output. */
  generatedAt: Date;
  /** Root used to resolve and constrain every output path. */
  outputRoot: string;
  /** Source module that generated outputs must not overwrite. */
  sourceModulePath?: string;
  /** Indentation used by JavaScript and TypeScript serializers. */
  fileIndent?: string;
  /** Omit generated headers across formats and field comments in .env output. */
  noEnvComments?: boolean;
  /** Only render matching projects. */
  projects?: readonly string[];
  /** Place every output directly in the output root. */
  flat?: boolean;
  /** How selected fields marked with `secret: true` are rendered. */
  secrets?: SecretRenderPolicy;
}>;

export type GenerateEnvOptions = Readonly<{
  envName: string;
  outputRoot: string;
  dryRun?: boolean;
  fileIndent?: string;
  sourceModulePath?: string;
  writer?: Writer;
  noEnvComments?: boolean;
  projects?: readonly string[];
  flat?: boolean;
  allowPlaintextSecrets?: boolean;
}>;

export type GenerateEnvByNameOptions = Readonly<{
  envName: string;
  outputRoot: string;
  cwd?: string;
  dryRun?: boolean;
  noEnvComments?: boolean;
  projects?: readonly string[];
  flat?: boolean;
  allowPlaintextSecrets?: boolean;
}>;

export type SchemaValidator<T extends Record<string, unknown>> = (
  v: unknown,
) => T | ArkErrors;
