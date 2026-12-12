#!/usr/bin/env bun

import { chmod, lstat, mkdir, rename, rm, stat } from "node:fs/promises";

import path from "node:path";
import { ArkErrors, type } from "arktype";
import { Glob } from "bun";
import _ from "lodash";
import { envValueToString, serializeEnvObject } from "./env";
import { serializeJsObject, serializeJsValue } from "./js";
import { serializeTomlObject } from "./toml";
import { serializeYamlObject } from "./yaml";

declare global {
  interface ArkEnv {
    meta(): {
      secret?: boolean;
    };
  }
}

export { ArkErrors, type };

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
  [P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P];
};

/**
 * Makes all properties in an object type optional and readonly recursively
 * @template T - The type to make partially optional and readonly
 */
export type DeepPartialReadonly<T> = Readonly<{
  [P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P];
}>;

// Get all valid paths from an object type
export type PathsToStringProps<
  T,
  K extends keyof T = keyof T,
> = K extends keyof T
  ? T[K] extends object
    ? T[K] extends unknown[]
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
type ExportConfig<T extends string> = {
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

export type ExportEnvSchema = Record<string, unknown> & {
  $schema: {
    configure: () => { json: { required?: Field[]; optional?: Field[] } };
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
  /** Method to update the environment object */
  setEnv: (env: T) => void;
};

/**
 * Gets an environment variable with type conversion
 * @param name - Environment variable name
 * @param defaultValue - Default value if env var is not set
 * @returns The environment variable value or default value
 */
export function getEnvVar(name: string, defaultValue: string): string;
export function getEnvVar(name: string, defaultValue: number): number;
export function getEnvVar(name: string, defaultValue: boolean): boolean;
export function getEnvVar(
  name: string,
  defaultValue: string | number | boolean,
): string | number | boolean;
export function getEnvVar(
  name: string,
  defaultValue: string | number | boolean,
): string | number | boolean {
  const val = process.env[name];
  if (val === undefined) {
    return defaultValue;
  }

  switch (typeof defaultValue) {
    case "number": {
      if (val.trim() === "") return defaultValue;
      const numberValue = Number(val);
      return Number.isFinite(numberValue) ? numberValue : defaultValue;
    }
    case "boolean":
      switch (val.toLowerCase()) {
        case "true":
        case "1":
          return true;
        case "false":
        case "0":
          return false;
        default:
          return defaultValue;
      }
    default:
      return val;
  }
}

/**
 * Creates a lazy environment variable getter
 * @param name - Environment variable name
 * @param defaultValue - Default value if env var is not set
 * @returns A function that returns the environment variable value
 */
export function envVar(name: string, defaultValue: string): () => string;
export function envVar(name: string, defaultValue: number): () => number;
export function envVar(name: string, defaultValue: boolean): () => boolean;
export function envVar(
  name: string,
  defaultValue: string | number | boolean,
): () => string | number | boolean;
export function envVar(
  name: string,
  defaultValue: string | number | boolean,
): () => string | number | boolean {
  return () => getEnvVar(name, defaultValue);
}

const MISSING_SECRET_PREFIX = "\0__GENENVS_MISSING_SECRET__:";

function isMissingSecret(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(MISSING_SECRET_PREFIX);
}

function getMissingSecretEnvName(marker: string): string {
  return marker.slice(MISSING_SECRET_PREFIX.length);
}

function hasMissingSecret(
  value: unknown,
  seen: Set<object> = new Set(),
): boolean {
  if (isMissingSecret(value)) return true;
  if (value === null || typeof value !== "object" || value instanceof Date) {
    return false;
  }
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => hasMissingSecret(item, seen));
  }
  return Object.values(value).some((child) => hasMissingSecret(child, seen));
}

function assertNoMissingSecrets(
  value: unknown,
  currentPath: readonly string[],
  seen: Set<object> = new Set(),
): void {
  if (isMissingSecret(value)) {
    const envName = getMissingSecretEnvName(value);
    throw new Error(
      `required secret environment variable <${envName}> for field <${currentPath.join(".")}> is not set`,
    );
  }
  if (value === null || typeof value !== "object" || value instanceof Date) {
    return;
  }
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoMissingSecrets(item, currentPath, seen);
    }
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    assertNoMissingSecrets(child, [...currentPath, key], seen);
  }
}

/**
 * Creates a lazy required secret environment variable getter.
 * Resolves to process.env[name] when non-empty; otherwise emits an internal
 * marker that is redacted in preview/diff/check/manifest and fails closed when
 * plaintext secret rendering is requested.
 */
export function secretEnvVar(name: string): () => string {
  return () => {
    const val = process.env[name];
    return val !== undefined && val !== ""
      ? val
      : `${MISSING_SECRET_PREFIX}${name}`;
  };
}

/**
 * Defines a required secret string schema field backed by process.env[name].
 */
export function secretEnv(name: string) {
  return type("string").configure({ secret: true }).default(secretEnvVar(name));
}

/**
 * Removes specified character from the start of a string
 * @param str - Input string
 * @param char - Character to remove
 * @returns String with leading character removed
 */
export function trimStart(str: string, char: string): string {
  let _str = str;
  while (_str.startsWith(char)) {
    _str = _str.slice(char.length);
  }
  return _str;
}

/**
 * Removes specified character from the end of a string
 * @param str - Input string
 * @param char - Character to remove
 * @returns String with trailing character removed
 */
export function trimEnd(str: string, char: string): string {
  let _str = str;
  while (_str.endsWith(char)) {
    _str = _str.slice(0, -char.length);
  }
  return _str;
}

/**
 * Creates a configuration object for managing environment variables
 * @template T - Type of the environment object
 * @param env - Environment object
 * @param paths - Export configurations
 * @returns Environment configuration object
 */
export function makeConfig<T extends ExportEnvSchema>(
  env: T,
  ..._paths: Array<Prettify<ExportConfig<DotPaths<T>>>>
): Prettify<ExportEnv<T>> {
  const paths = _paths.flatMap(({ files, ...config }) =>
    Array.from(new Set([config.file, ...(files ?? [])]), (file) => ({
      ...config,
      file,
    })),
  );

  const r = {
    env,
    paths,
    setEnv<E extends T>(env: E) {
      r.env = env;
    },
  };

  return r;
}

/**
 * Creates an environment object by merging multiple partial configurations
 * @template T - Type of the environment object
 * @param schema - Validation schema function
 * @param a - Base environment configuration
 * @param rest - Additional partial configurations to merge
 * @returns Validated and merged environment object
 * @throws Error if validation fails
 */
export function makeEnv<T extends Record<string, unknown>>(
  schema: (v: unknown) => T | ArkErrors,
  a: DeepPartialReadonly<T>,
  ...rest: DeepPartialReadonly<T>[]
): Prettify<Readonly<T & ExportEnvSchema>> {
  let tmp: typeof a;
  try {
    tmp = structuredClone(a);
  } catch (_error) {
    tmp = _.cloneDeep(a);
  }
  delete (tmp as Record<string, unknown>).$schema;

  for (const b of rest) {
    _.mergeWith(tmp, b, (_a, b) => {
      if (_.isArray(b)) {
        return _.cloneDeep(b);
      }
    });
  }

  const res = schema(tmp);
  if (res instanceof ArkErrors) {
    throw new Error(res.summary);
  }

  (res as T & { $schema: typeof schema }).$schema = schema;
  return res as Prettify<Readonly<T & ExportEnvSchema>>;
}

/**
 * Sorts dot-notation paths in a consistent order
 * @param paths - Array of dot-notation paths
 * @returns Sorted array of paths
 */
export function sortObjectPaths(paths: string[]): string[] {
  return paths.sort((a, b) => {
    const segmentsA = a.split(".");
    const segmentsB = b.split(".");

    const minLength = Math.min(segmentsA.length, segmentsB.length);

    // Compare each segment
    for (let i = 0; i < minLength; i++) {
      if (segmentsA[i] !== segmentsB[i]) {
        return segmentsA[i].localeCompare(segmentsB[i]);
      }
    }

    // If all segments match up to minLength, shorter paths come first
    return segmentsA.length - segmentsB.length;
  });
}

/**
 * Retrieves a value from an object using a dot-notation path
 * @param o - Source object
 * @param paths - Array of path segments
 * @returns Value at the specified path
 * @throws Error if path is invalid
 */
function getValueFromPath(o: unknown, paths: string[]): unknown {
  let p = o;

  while (paths.length > 0) {
    const path = paths.shift();
    if (path === "" || path === undefined) continue;
    if (p instanceof Object && Object.hasOwn(p, path)) {
      p = (p as { [key: string]: unknown })[path];
      continue;
    }
    throw new Error(`${path} not found in ${p}`);
  }

  return p;
}

/**
 * Minimizes a set of dot-notation paths by removing redundant parent paths
 * @param keys - Array of dot-notation paths
 * @returns Minimized array of paths
 *
 * must preserve order of input keys
 */
export function minimizeKeys(keys: string[]): string[] {
  if (keys.length <= 1) return keys;

  // Remove leading dots, but track original indices and keys
  const normalized = keys.map((key, index) => ({
    original: key,
    normalized: key.startsWith(".") ? key.substring(1) : key,
    index,
  }));

  // Track which keys should be included in final result
  const include = new Array(keys.length).fill(true);

  // Find redundant keys in O(n²) but with early termination
  for (let i = 0; i < normalized.length; i++) {
    if (!include[i]) continue; // Skip already excluded keys

    const a = normalized[i].normalized;
    const aPrefix = `${a}.`;

    for (let j = 0; j < normalized.length; j++) {
      if (i === j || !include[j]) continue;

      const b = normalized[j].normalized;

      // If a is a parent of b, mark b for exclusion
      if (b.startsWith(aPrefix)) {
        include[j] = false;
      }
      // If b is a parent of a, mark a for exclusion
      else if (a.startsWith(`${b}.`)) {
        include[i] = false;
        break; // No need to check further pairs with a
      }
    }
  }

  // Build result array preserving original order
  return normalized
    .filter((_, i) => include[i])
    .sort((a, b) => a.index - b.index)
    .map((item) => item.normalized);
}

interface SerializeOptions {
  indent?: string;
  format?: "JS" | "TS" | "YAML" | "TOML" | "ENV";
  prefix?: string;
  descriptions?: Record<string, { description: string; secret: boolean }>;
}

function serializeObject(value: unknown, options: SerializeOptions): string {
  if (typeof value !== "object" || value === null) {
    return serializeJsValue(value);
  }

  const obj = value as Record<string, unknown>;
  switch (options.format) {
    case "JS":
    case "TS":
      return serializeJsObject(options.format, Object.entries(obj), options);
    case "YAML":
      return serializeYamlObject(
        obj,
        options.indent || "",
        options.descriptions,
      );
    case "TOML":
      return serializeTomlObject(obj, options.descriptions);
    case "ENV":
      return serializeEnvObject(Object.entries(obj), options);
    default:
      throw new Error(`Unsupported format: ${options.format}`);
  }
}

// Define a common interface for writers
interface Writer {
  write(chunk: string): boolean | number | Promise<number>;
}

async function validateDestinationPath(
  outputRoot: string,
  destination: string,
): Promise<void> {
  const relativePath = path.relative(outputRoot, destination);
  let currentPath = outputRoot;

  for (const segment of relativePath.split(path.sep)) {
    if (!segment) continue;
    currentPath = path.join(currentPath, segment);
    try {
      const destinationStat = await lstat(currentPath);
      if (destinationStat.isSymbolicLink()) {
        throw new Error(
          `output destination <${destination}> contains symbolic link <${currentPath}>`,
        );
      }
      if (currentPath === destination && !destinationStat.isFile()) {
        throw new Error(
          `output destination <${destination}> must be a regular file`,
        );
      }
      if (currentPath !== destination && !destinationStat.isDirectory()) {
        throw new Error(
          `output destination parent <${currentPath}> must be a directory`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

function escapeCommentControlCharacters(value: string): string {
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    const isDisallowedControl =
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f;
    return isDisallowedControl
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : character;
  }).join("");
}

type Field = {
  key: string;
  value?: unknown;
};

type SchemaNode = {
  meta?: string | { description?: string; secret?: boolean };
  optional?: Field[];
  required?: Field[];
  [key: string]: unknown;
};

export function getSchemaDescriptions(schema: {
  configure: () => { json: SchemaNode };
}) {
  const descriptions: Record<string, { description: string; secret: boolean }> =
    {};
  const conf = schema.configure();

  function processFields(fields: Field[], prefix: string) {
    for (const field of fields) {
      const fullKey = prefix ? `${prefix}.${field.key}` : field.key;
      processNode(field.value, fullKey);
    }
  }

  function processNode(node: unknown, currentPath: string): void {
    if (Array.isArray(node)) {
      for (const child of node) processNode(child, currentPath);
      return;
    }
    if (!node || typeof node !== "object") return;

    const schemaNode = node as SchemaNode;
    const meta = schemaNode.meta;
    if (meta !== undefined && currentPath) {
      const previous = descriptions[currentPath];
      const description =
        typeof meta === "string"
          ? meta || previous?.description || ""
          : meta.description || previous?.description || "";
      const secret =
        previous?.secret === true ||
        (typeof meta === "object" && meta.secret === true);
      descriptions[currentPath] = { description, secret };
    }

    processFields(schemaNode.required ?? [], currentPath);
    processFields(schemaNode.optional ?? [], currentPath);

    for (const [key, child] of Object.entries(schemaNode)) {
      if (["meta", "required", "optional"].includes(key)) continue;
      processNode(child, currentPath);
    }
  }

  processNode(conf.json, "");
  return descriptions;
}

/** An environment artifact rendered in memory without filesystem writes. */
export type RenderedEnvFile = Readonly<{
  path: string;
  content: string;
  project: string;
  format: RenderedEnvFormat;
  variables?: readonly RenderedEnvVariable[];
}>;

/** Output formats supported by in-memory rendering. */
export type RenderedEnvFormat = "env" | "js" | "ts" | "yaml" | "toml";

/** A flattened variable exposed by an ENV artifact. */
export type RenderedEnvVariable = Readonly<{
  name: string;
  value: string;
  secret: boolean;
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
  /** Omit comments and headers from .env output. */
  noEnvComments?: boolean;
  /** Only render matching projects. */
  projects?: readonly string[];
  /** Place every output directly in the output root. */
  flat?: boolean;
  /** How selected fields marked with `secret: true` are rendered. */
  secrets?: SecretRenderPolicy;
}>;

function pathStartsWith(
  pathSegments: readonly string[],
  prefix: readonly string[],
): boolean {
  return (
    prefix.length <= pathSegments.length &&
    prefix.every((segment, index) => pathSegments[index] === segment)
  );
}

function redactSecretValue(
  value: unknown,
  currentPath: readonly string[],
  secretPaths: readonly { segments: readonly string[] }[],
): unknown {
  if (
    isMissingSecret(value) ||
    secretPaths.some(({ segments }) => pathStartsWith(currentPath, segments))
  ) {
    return "[REDACTED]";
  }

  const descendantSecrets = secretPaths.filter(({ segments }) =>
    pathStartsWith(segments, currentPath),
  );
  if (descendantSecrets.length === 0 && !hasMissingSecret(value)) {
    return value;
  }
  if (value === null || typeof value !== "object" || value instanceof Date) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) =>
      redactSecretValue(item, currentPath, descendantSecrets),
    );
  }

  const redacted = Object.create(null) as Record<string, unknown>;
  for (const [key, childValue] of Object.entries(value)) {
    redacted[key] = redactSecretValue(
      childValue,
      [...currentPath, key],
      descendantSecrets,
    );
  }
  return redacted;
}

function collectRenderedEnvVariables(
  value: unknown,
  valuePath: readonly string[],
  nameSegments: readonly string[],
  prefix: string | undefined,
  secretPaths: readonly { segments: readonly string[] }[],
  secrets: SecretRenderPolicy,
  variables: Map<string, RenderedEnvVariable>,
): void {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (entries.length > 0) {
      for (const [key, childValue] of entries) {
        collectRenderedEnvVariables(
          childValue,
          [...valuePath, key],
          [...nameSegments, key],
          prefix,
          secretPaths,
          secrets,
          variables,
        );
      }
      return;
    }
  }

  const name =
    `${prefix ? `${prefix}_` : ""}${nameSegments.join("_")}`.toUpperCase();
  if (variables.has(name)) {
    throw new Error(`duplicate ENV key <${name}>`);
  }
  const secret =
    hasMissingSecret(value) ||
    secretPaths.some(
      ({ segments }) =>
        pathStartsWith(valuePath, segments) ||
        pathStartsWith(segments, valuePath),
    );
  variables.set(name, {
    name,
    value:
      secret && secrets === "redact" ? "[REDACTED]" : envValueToString(value),
    secret,
  });
}

/**
 * Renders environment configuration into memory without writing files.
 */
export function renderEnv<T extends ExportEnvSchema>(
  _config: Prettify<ExportEnv<T>>,
  options: RenderEnvOptions,
): readonly RenderedEnvFile[] {
  const {
    fileIndent = "",
    flat = false,
    generatedAt,
    noEnvComments = false,
    outputRoot: baseDir,
    projects: _projects,
    secrets = "error",
    sourceModulePath: modFIlename,
  } = options;
  if (!(["error", "redact", "include"] as const).includes(secrets)) {
    throw new Error(`invalid secret rendering policy <${secrets}>`);
  }
  const isProjectsFiltered = _projects && _projects.length > 0;
  const projects = new Set(_projects ?? []);
  const outputRoot = path.resolve(baseDir);
  const sourceModulePath = modFIlename ? path.resolve(modFIlename) : undefined;
  const plannedFiles = new Map<
    string,
    {
      chunks: string[];
      format: RenderedEnvFormat;
      project: string;
      variables?: Map<string, RenderedEnvVariable>;
    }
  >();
  const descriptions = getSchemaDescriptions(_config.env.$schema);
  const secretPaths = Object.entries(descriptions)
    .filter(([, metadata]) => metadata.secret)
    .map(([secretPath]) => ({
      path: secretPath,
      segments: secretPath.split("."),
    }));

  const filteredConfig = _config.paths.filter((config) => {
    if (isProjectsFiltered && !projects.has(config.project ?? "default")) {
      return false;
    }
    return true;
  });

  // we need to check that all projects in the set exists
  const missingProjects = Array.from(projects).filter(
    (project) =>
      !filteredConfig.some(
        (config) => (config.project ?? "default") === project,
      ),
  );
  if (missingProjects.length > 0) {
    throw new Error(`Projects not found: ${missingProjects.join(", ")}`);
  }

  for (const config of filteredConfig) {
    if (path.isAbsolute(config.file)) {
      throw new Error(`output file path <${config.file}> must be relative`);
    }

    const file = config.file;

    let fileExt = path.extname(file);
    if (!fileExt) {
      fileExt = path.basename(file);
    }

    let fileType: "JS" | "TS" | "ENV" | "YAML" | "TOML" | "none" = "none";
    let commentPrefix = "";

    switch (fileExt) {
      case ".js":
        fileType = "JS";
        commentPrefix = "// ";
        break;
      case ".ts":
        fileType = "TS";
        commentPrefix = "// ";
        break;
      case ".env":
        fileType = "ENV";
        commentPrefix = "# ";
        break;
      case ".yaml":
      case ".yml":
        fileType = "YAML";
        commentPrefix = "# ";
        break;
      case ".toml":
        fileType = "TOML";
        commentPrefix = "# ";
        break;
      default:
        throw new Error(`unknown extension ${fileExt} for ${file}`);
    }

    const keys = minimizeKeys(config.keys);
    const stripSegments = config.stripPrefix
      ? config.stripPrefix.split(".").filter((p) => p !== "")
      : [];
    const unsafeStripSegment = stripSegments.find((segment) =>
      ["__proto__", "constructor", "prototype"].includes(segment),
    );
    if (unsafeStripSegment) {
      throw new Error(
        `unsafe path segment <${unsafeStripSegment}> in stripPrefix <${config.stripPrefix}>`,
      );
    }
    const stripDotPrefix =
      stripSegments.length > 0 ? `${stripSegments.join(".")}.` : "";
    const scopedDescriptions =
      stripDotPrefix === ""
        ? descriptions
        : Object.fromEntries(
            Object.entries(descriptions)
              .filter(([descPath]) => descPath.startsWith(stripDotPrefix))
              .map(([descPath, meta]) => [
                descPath.slice(stripDotPrefix.length),
                meta,
              ]),
          );

    for (const dir of config.dirs) {
      if (path.isAbsolute(dir)) {
        throw new Error(`output directory path <${dir}> must be relative`);
      }

      const filename = flat ? path.basename(file) : path.join(dir, file);
      const absPath = path.resolve(outputRoot, filename);
      const relativePath = path.relative(outputRoot, absPath);
      const isOutsideOutputRoot =
        relativePath === ".." ||
        relativePath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativePath);

      if (isOutsideOutputRoot) {
        throw new Error(
          `in file "${modFIlename ?? "<unknown>"}" destination <${filename}> resolving to <${absPath}> must be inside the output root <${outputRoot}>`,
        );
      }

      if (sourceModulePath && absPath === sourceModulePath) {
        throw new Error(
          `output destination <${absPath}> must not overwrite its source module`,
        );
      }

      if (plannedFiles.has(absPath)) {
        throw new Error(`duplicate output destination <${absPath}>`);
      }

      const output: string[] = [];
      const variables =
        fileType === "ENV" ? new Map<string, RenderedEnvVariable>() : undefined;
      plannedFiles.set(absPath, {
        chunks: output,
        format: fileType.toLowerCase() as RenderedEnvFormat,
        project: config.project ?? "default",
        variables,
      });

      if (!noEnvComments) {
        let header = `file generated on: ${generatedAt.toISOString()} - do not edit all modification will be lost !\n`;

        if (config.header) {
          header = `${header}\n${config.header}`;
        }
        const tmp = header.split(/\r\n|[\n\r\u2028\u2029]/);
        for (let line of tmp) {
          line = line.trimEnd();
          if (line === "") {
            output.push("\n");
          } else {
            const safeLine = escapeCommentControlCharacters(line);
            output.push(`${commentPrefix}${safeLine}\n`);
          }
        }
      }

      let jsObject: Record<string, unknown> | null = null;
      const envEntries: [string, unknown][] = [];
      let yamlObject: Record<string, unknown> | null = null;
      let tomlObject: Record<string, unknown> | null = null;

      for (const key of keys) {
        const objPaths = key.split(".");
        // Remove empty segments (from leading/trailing dots)
        const cleanPaths = objPaths.filter((p) => p !== "");
        const unsafePathSegment = cleanPaths.find((segment) =>
          ["__proto__", "constructor", "prototype"].includes(segment),
        );
        if (unsafePathSegment) {
          throw new Error(
            `unsafe path segment <${unsafePathSegment}> in export key <${key}>`,
          );
        }
        const selectedSecret = secretPaths.find(
          ({ segments }) =>
            pathStartsWith(cleanPaths, segments) ||
            pathStartsWith(segments, cleanPaths),
        );
        const selectedValue = getValueFromPath(_config.env, [...cleanPaths]);
        const containsMissingSecret = hasMissingSecret(selectedValue);
        if ((selectedSecret || containsMissingSecret) && secrets === "error") {
          throw new Error(
            `secret field <${selectedSecret?.path ?? cleanPaths.join(".")}> requires an explicit rendering policy`,
          );
        }
        if (secrets === "include") {
          assertNoMissingSecrets(selectedValue, cleanPaths);
        }
        const value =
          (selectedSecret || containsMissingSecret) && secrets === "redact"
            ? redactSecretValue(selectedValue, cleanPaths, secretPaths)
            : selectedValue;

        const emitEntries: Array<{
          outputPaths: string[];
          valuePath: string[];
          selected: unknown;
          rendered: unknown;
        }> = [];

        if (stripSegments.length > 0) {
          if (!pathStartsWith(cleanPaths, stripSegments)) {
            throw new Error(
              `export key <${key}> does not match stripPrefix <${config.stripPrefix}>`,
            );
          }
          if (cleanPaths.length === stripSegments.length) {
            if (
              selectedValue === null ||
              typeof selectedValue !== "object" ||
              Array.isArray(selectedValue) ||
              selectedValue instanceof Date
            ) {
              throw new Error(
                `stripPrefix <${config.stripPrefix}> cannot strip leaf key <${key}>`,
              );
            }
            const rawRecord = selectedValue as Record<string, unknown>;
            if (value === "[REDACTED]") {
              for (const [childKey, childSelected] of Object.entries(
                rawRecord,
              )) {
                if (
                  ["__proto__", "constructor", "prototype"].includes(childKey)
                ) {
                  throw new Error(
                    `unsafe path segment <${childKey}> in export key <${key}>`,
                  );
                }
                emitEntries.push({
                  outputPaths: [childKey],
                  valuePath: [...cleanPaths, childKey],
                  selected: childSelected,
                  rendered: "[REDACTED]",
                });
              }
            } else {
              if (
                value === null ||
                typeof value !== "object" ||
                Array.isArray(value) ||
                value instanceof Date
              ) {
                throw new Error(
                  `stripPrefix <${config.stripPrefix}> cannot strip leaf key <${key}>`,
                );
              }
              for (const [childKey, childRendered] of Object.entries(value)) {
                if (
                  ["__proto__", "constructor", "prototype"].includes(childKey)
                ) {
                  throw new Error(
                    `unsafe path segment <${childKey}> in export key <${key}>`,
                  );
                }
                emitEntries.push({
                  outputPaths: [childKey],
                  valuePath: [...cleanPaths, childKey],
                  selected: rawRecord[childKey],
                  rendered: childRendered,
                });
              }
            }
          } else {
            emitEntries.push({
              outputPaths: cleanPaths.slice(stripSegments.length),
              valuePath: cleanPaths,
              selected: selectedValue,
              rendered: value,
            });
          }
        } else {
          emitEntries.push({
            outputPaths: cleanPaths,
            valuePath: cleanPaths,
            selected: selectedValue,
            rendered: value,
          });
        }

        for (const entry of emitEntries) {
          const outPaths = [...entry.outputPaths];
          switch (fileType) {
            case "JS":
            case "TS":
              {
                if (!jsObject) jsObject = {};
                let childObject = jsObject;
                const lastKey = outPaths.pop();
                for (const objPath of outPaths) {
                  const nextObject = (childObject[objPath] ?? {}) as Record<
                    string,
                    unknown
                  >;
                  childObject[objPath] = nextObject;
                  childObject = nextObject;
                }
                childObject[lastKey as keyof typeof childObject] =
                  entry.rendered;
              }
              break;
            case "ENV":
              envEntries.push([outPaths.join("_"), entry.rendered]);
              collectRenderedEnvVariables(
                entry.selected,
                entry.valuePath,
                outPaths,
                config.prefix,
                secretPaths,
                secrets,
                variables as Map<string, RenderedEnvVariable>,
              );
              break;
            case "YAML":
              {
                if (!yamlObject) yamlObject = {};
                let childObject = yamlObject;
                const lastKey = outPaths.pop();
                for (const objPath of outPaths) {
                  const nextObject = (childObject[objPath] ?? {}) as Record<
                    string,
                    unknown
                  >;
                  childObject[objPath] = nextObject;
                  childObject = nextObject;
                }
                childObject[lastKey as keyof typeof childObject] =
                  entry.rendered;
              }
              break;
            case "TOML":
              {
                if (!tomlObject) tomlObject = {};
                let current = tomlObject;
                const lastKey = outPaths[outPaths.length - 1];
                const parentPaths = outPaths.slice(0, -1);
                for (const objPath of parentPaths) {
                  current[objPath] = current[objPath] || {};
                  current = current[objPath] as Record<string, unknown>;
                }
                current[lastKey] = entry.rendered;
              }
              break;
          }
        }
      }

      // Write the complete JS object at once
      if (jsObject) {
        const serialized = serializeObject(jsObject, {
          format: fileType,
          indent: fileIndent,
          descriptions: scopedDescriptions,
        });
        if (serialized.trim() !== "") {
          output.push(serialized, "\n");
        }
      }

      if (envEntries.length > 0) {
        const serialized = serializeEnvObject(envEntries, {
          format: "ENV",
          indent: "",
          prefix: config.prefix,
          descriptions: scopedDescriptions,
          noComments: noEnvComments,
        });
        output.push(serialized, "\n");
      }

      if (yamlObject) {
        const serialized = serializeObject(yamlObject, {
          format: "YAML",
          indent: "",
          descriptions: scopedDescriptions,
        });
        if (serialized.trim() !== "") {
          output.push(serialized, "\n");
        }
      }

      // Write the complete TOML object at once
      if (tomlObject) {
        const serialized = serializeObject(tomlObject, {
          format: "TOML",
          indent: "",
          descriptions: scopedDescriptions,
        });
        if (serialized.trim() !== "") {
          output.push(serialized, "\n");
        }
      }
    }
  }

  return Array.from(plannedFiles, ([filePath, artifact]) => ({
    path: filePath,
    content: artifact.chunks.join(""),
    project: artifact.project,
    format: artifact.format,
    ...(artifact.variables
      ? { variables: Array.from(artifact.variables.values()) }
      : {}),
  }));
}

/**
 * Generates environment variable files based on configuration.
 */
export async function generateEnv<T extends ExportEnvSchema>(
  dryRun: boolean,
  envName: string,
  config: Prettify<ExportEnv<T>>,
  fileIndent: string,
  modFIlename: string,
  baseDir: string,
  testWriter?: Writer,
  noEnvComments = false,
  projects?: string[],
  flat = false,
  allowPlaintextSecrets = false,
) {
  const outputRoot = path.resolve(baseDir);
  let sourceModulePath: string | undefined;
  try {
    await lstat(modFIlename);
    sourceModulePath = modFIlename;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const renderedFiles = renderEnv(config, {
    fileIndent,
    flat,
    generatedAt: new Date(),
    noEnvComments,
    outputRoot,
    projects,
    secrets: dryRun ? "redact" : allowPlaintextSecrets ? "include" : "error",
    sourceModulePath,
  });

  for (const renderedFile of renderedFiles) {
    await validateDestinationPath(outputRoot, renderedFile.path);
  }

  if (dryRun) {
    for (const renderedFile of renderedFiles) {
      console.log(`generating env file: ${envName} → ${renderedFile.path}`);
      await (testWriter ?? Bun.stdout).write(renderedFile.content);
    }
    return;
  }

  const stagedFiles: Array<{
    absPath: string;
    backupPath?: string;
    committed: boolean;
    tempPath: string;
  }> = [];

  try {
    for (const renderedFile of renderedFiles) {
      const absPath = renderedFile.path;
      console.log(`generating env file: ${envName} → ${absPath}`);
      await mkdir(path.dirname(absPath), { recursive: true });
      await validateDestinationPath(outputRoot, absPath);
      const tempPath = path.join(
        path.dirname(absPath),
        `.${path.basename(absPath)}.genenvs-${crypto.randomUUID()}.tmp`,
      );
      stagedFiles.push({ absPath, committed: false, tempPath });
      await Bun.write(tempPath, renderedFile.content);
    }

    for (const stagedFile of stagedFiles) {
      await validateDestinationPath(outputRoot, stagedFile.absPath);
      try {
        const targetStat = await lstat(stagedFile.absPath);
        if (!targetStat.isFile()) {
          throw new Error(
            `output destination <${stagedFile.absPath}> must be a regular file`,
          );
        }
        await chmod(stagedFile.tempPath, targetStat.mode & 0o7777);
        stagedFile.backupPath = `${stagedFile.absPath}.genenvs-${crypto.randomUUID()}.bak`;
        await rename(stagedFile.absPath, stagedFile.backupPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      await rename(stagedFile.tempPath, stagedFile.absPath);
      stagedFile.committed = true;
    }
  } catch (error) {
    for (const stagedFile of stagedFiles.toReversed()) {
      if (stagedFile.committed) {
        await rm(stagedFile.absPath, { force: true });
      }
      if (stagedFile.backupPath) {
        await rename(stagedFile.backupPath, stagedFile.absPath);
      }
      await rm(stagedFile.tempPath, { force: true });
    }
    throw error;
  }

  await Promise.allSettled(
    stagedFiles.map(({ backupPath }) =>
      backupPath ? rm(backupPath, { force: true }) : Promise.resolve(),
    ),
  );
}

/**
 * Generates environment variable files for a named configuration
 * @param dryRun - If true, only simulates file generation
 * @param envName - Name of the environment configuration
 * @param baseDir - Base directory for file generation
 * @param noEnvComments - Whether to include comments in env files
 * @param projects - Optional list of projects to filter
 * @param flat - Whether to flatten the output directory structure
 */
const loadedEnvironmentConfigs = new Map<string, ExportEnv<ExportEnvSchema>>();

function validateEnvironmentName(envName: string): void {
  if (
    envName.length === 0 ||
    envName === "." ||
    envName === ".." ||
    envName.includes("/") ||
    envName.includes("\\") ||
    envName.includes("\0")
  ) {
    throw new Error(`invalid environment name: ${envName}`);
  }
}

async function loadEnvironmentConfig(
  envName: string,
  baseDir = process.cwd(),
): Promise<{
  config: ExportEnv<ExportEnvSchema>;
  modulePath: string;
}> {
  validateEnvironmentName(envName);

  const modName = `${envName}.env.ts`;
  const modPath = path.resolve(baseDir, modName);
  let envConfig = loadedEnvironmentConfigs.get(modPath);
  if (!envConfig) {
    const mod = await import(modPath);
    const importedConfig = mod.config as ExportEnv<ExportEnvSchema> | undefined;
    if (!importedConfig) {
      throw new Error(`No config found for ${envName}`);
    }

    const snapshot = {
      env: importedConfig.env,
      paths: importedConfig.paths.map((config) => ({
        ...config,
        dirs: [...config.dirs],
        keys: [...config.keys],
      })),
      setEnv(env: ExportEnvSchema) {
        snapshot.env = env;
      },
    } satisfies ExportEnv<ExportEnvSchema>;
    loadedEnvironmentConfigs.set(modPath, snapshot);
    envConfig = snapshot;
  }

  return { config: envConfig, modulePath: modPath };
}

export async function generateEnvByName(
  dryRun: boolean,
  envName: string,
  baseDir: string,
  noEnvComments: boolean,
  projects?: string[],
  flat = false,
  allowPlaintextSecrets = false,
) {
  const { config, modulePath } = await loadEnvironmentConfig(envName);

  return await generateEnv(
    dryRun,
    envName,
    config,
    "  ",
    modulePath,
    baseDir,
    undefined,
    noEnvComments,
    projects,
    flat,
    allowPlaintextSecrets,
  );
}

type CliOptions = {
  allowPlaintextSecrets: boolean;
  dryRun: boolean;
  cwd: string;
  noEnvComments: boolean;
  projects?: string[];
  rebase?: string;
  flat: boolean;
};

type CliCommand =
  | {
      name: "generate";
      description: string;
      options: CliOptions;
      args: string[];
    }
  | { name: "help"; description: string; options: CliOptions; args: string[] }
  | { name: "check"; description: string; options: CliOptions; args: string[] }
  | { name: "diff"; description: string; options: CliOptions; args: string[] }
  | {
      name: "manifest";
      description: string;
      options: CliOptions;
      args: string[];
    }
  | {
      name: "kubernetes";
      description: string;
      options: CliOptions;
      args: string[];
    }
  | { name: "exec"; description: string; options: CliOptions; args: string[] }
  | { name: "list"; description: string; options: CliOptions; args: string[] }
  | { name: "init"; description: string; options: CliOptions; args: string[] };

async function loadEnvironmentForCli(
  envName: string,
  baseDir: string,
): ReturnType<typeof loadEnvironmentConfig> {
  try {
    return await loadEnvironmentConfig(envName, baseDir);
  } catch {
    throw new Error(`${envName}: environment module could not be loaded`);
  }
}

async function renderEnvironmentForDiff(
  envName: string,
  baseDir: string,
  projects?: readonly string[],
): Promise<Map<string, string>> {
  const loaded = await loadEnvironmentForCli(envName, baseDir);

  try {
    const renderedFiles = renderEnv(loaded.config, {
      fileIndent: "  ",
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot: baseDir,
      projects,
      secrets: "redact",
      sourceModulePath: loaded.modulePath,
    });
    return new Map(
      renderedFiles.map((artifact) => [
        path.relative(baseDir, artifact.path).split(path.sep).join("/"),
        artifact.content,
      ]),
    );
  } catch (error) {
    throw new Error(
      `${envName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function printEnvironmentManifest(
  envName: string,
  baseDir: string,
  projects?: readonly string[],
  allowPlaintextSecrets = false,
): Promise<void> {
  const loaded = await loadEnvironmentForCli(envName, baseDir);

  try {
    const artifacts = renderEnv(loaded.config, {
      fileIndent: "  ",
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot: baseDir,
      projects,
      secrets: allowPlaintextSecrets ? "include" : "redact",
      sourceModulePath: loaded.modulePath,
    })
      .map((artifact) => ({
        project: artifact.project,
        path: path.relative(baseDir, artifact.path).split(path.sep).join("/"),
        format: artifact.format,
        content: artifact.content,
      }))
      .sort((left, right) => left.path.localeCompare(right.path));

    console.log(
      JSON.stringify(
        {
          schemaVersion: 1,
          environment: envName,
          artifacts,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    throw new Error(
      `${envName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function renderEnvironmentVariables(
  envName: string,
  baseDir: string,
  projects: readonly string[] | undefined,
  allowPlaintextSecrets: boolean,
): Promise<Map<string, Map<string, RenderedEnvVariable>>> {
  const loaded = await loadEnvironmentForCli(envName, baseDir);

  try {
    const renderedFiles = renderEnv(loaded.config, {
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot: baseDir,
      projects,
      secrets: allowPlaintextSecrets ? "include" : "error",
      sourceModulePath: loaded.modulePath,
    });
    const envFiles = renderedFiles.filter(
      (artifact) => artifact.format === "env",
    );
    if (envFiles.length === 0) {
      throw new Error("selected projects do not define any .env artifacts");
    }

    const variablesByProject = new Map<
      string,
      Map<string, RenderedEnvVariable>
    >();
    for (const artifact of envFiles) {
      const projectVariables =
        variablesByProject.get(artifact.project) ??
        new Map<string, RenderedEnvVariable>();
      for (const variable of artifact.variables ?? []) {
        const existing = projectVariables.get(variable.name);
        if (
          existing &&
          (existing.value !== variable.value ||
            existing.secret !== variable.secret)
        ) {
          throw new Error(
            `conflicting ENV key <${variable.name}> in project <${artifact.project}>`,
          );
        }
        projectVariables.set(variable.name, variable);
      }
      variablesByProject.set(artifact.project, projectVariables);
    }
    return variablesByProject;
  } catch (error) {
    throw new Error(
      `${envName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function kubernetesResourceName(project: string, envName: string): string {
  const name = `genenvs-${project}-${envName}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  if (!name) throw new Error("unable to derive a Kubernetes resource name");
  return name;
}

async function printKubernetesResources(
  envName: string,
  baseDir: string,
  projects: readonly string[] | undefined,
  allowPlaintextSecrets: boolean,
): Promise<void> {
  const variablesByProject = await renderEnvironmentVariables(
    envName,
    baseDir,
    projects,
    allowPlaintextSecrets,
  );
  const resources: unknown[] = [];
  const resourceNames = new Set<string>();

  for (const [project, variables] of Array.from(
    variablesByProject.entries(),
  ).sort(([left], [right]) => left.localeCompare(right))) {
    const publicData = Object.create(null) as Record<string, string>;
    const secretData = Object.create(null) as Record<string, string>;
    for (const variable of Array.from(variables.values()).sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable.name)) {
        throw new Error(
          `${envName}: ENV key <${variable.name}> is not valid for Kubernetes`,
        );
      }
      (variable.secret ? secretData : publicData)[variable.name] =
        variable.value;
    }

    const name = kubernetesResourceName(project, envName);
    if (Object.keys(publicData).length > 0) {
      if (resourceNames.has(name)) {
        throw new Error(
          `${envName}: multiple resources resolve to Kubernetes name <${name}>`,
        );
      }
      resourceNames.add(name);
      resources.push({
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: { name },
        data: publicData,
      });
    }
    if (Object.keys(secretData).length > 0) {
      const secretName = `${name.slice(0, 55).replace(/-+$/g, "")}-secrets`;
      if (resourceNames.has(secretName)) {
        throw new Error(
          `${envName}: multiple resources resolve to Kubernetes name <${secretName}>`,
        );
      }
      resourceNames.add(secretName);
      resources.push({
        apiVersion: "v1",
        kind: "Secret",
        metadata: { name: secretName },
        type: "Opaque",
        stringData: secretData,
      });
    }
  }

  console.log(
    resources.map((resource) => serializeYamlObject(resource)).join("\n---\n"),
  );
}

async function executeWithEnvironment(
  envName: string,
  command: readonly string[],
  baseDir: string,
  projects: readonly string[] | undefined,
  allowPlaintextSecrets: boolean,
): Promise<number> {
  const variablesByProject = await renderEnvironmentVariables(
    envName,
    baseDir,
    projects,
    allowPlaintextSecrets,
  );
  const childEnv = { ...process.env };
  const injected = new Map<string, string>();
  for (const variables of variablesByProject.values()) {
    for (const variable of variables.values()) {
      const existing = injected.get(variable.name);
      if (existing !== undefined && existing !== variable.value) {
        throw new Error(
          `${envName}: conflicting ENV key <${variable.name}> across selected projects`,
        );
      }
      injected.set(variable.name, variable.value);
      childEnv[variable.name] = variable.value;
    }
  }

  const child = Bun.spawn([...command], {
    cwd: baseDir,
    env: childEnv,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return await child.exited;
}

function splitLinesForDiff(content: string): string[] {
  if (content === "") return [];
  return content.endsWith("\n")
    ? content.slice(0, -1).split("\n")
    : content.split("\n");
}

function printDiffContent(prefix: "-" | "+", content: string): void {
  for (const line of splitLinesForDiff(content)) {
    console.log(`${prefix}${line}`);
  }
}

type DiffOp = {
  kind: "equal" | "delete" | "insert";
  line: string;
  leftLine: number;
  rightLine: number;
};

function computeDiffOps(
  leftLines: readonly string[],
  rightLines: readonly string[],
): DiffOp[] {
  let prefixLen = 0;
  const maxPrefix = Math.min(leftLines.length, rightLines.length);
  while (
    prefixLen < maxPrefix &&
    leftLines[prefixLen] === rightLines[prefixLen]
  ) {
    prefixLen++;
  }

  let suffixLen = 0;
  const maxSuffix = Math.min(
    leftLines.length - prefixLen,
    rightLines.length - prefixLen,
  );
  while (
    suffixLen < maxSuffix &&
    leftLines[leftLines.length - 1 - suffixLen] ===
      rightLines[rightLines.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefixLen; i++) {
    ops.push({
      kind: "equal",
      line: leftLines[i],
      leftLine: i + 1,
      rightLine: i + 1,
    });
  }

  const midLeft = leftLines.slice(prefixLen, leftLines.length - suffixLen);
  const midRight = rightLines.slice(prefixLen, rightLines.length - suffixLen);
  const n = midLeft.length;
  const m = midRight.length;

  if ((n + 1) * (m + 1) > 2_000_000) {
    for (let i = 0; i < n; i++) {
      ops.push({
        kind: "delete",
        line: midLeft[i],
        leftLine: prefixLen + i + 1,
        rightLine: prefixLen,
      });
    }
    for (let j = 0; j < m; j++) {
      ops.push({
        kind: "insert",
        line: midRight[j],
        leftLine: prefixLen + n,
        rightLine: prefixLen + j + 1,
      });
    }
  } else {
    const dp = new Int32Array((n + 1) * (m + 1));
    const stride = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (midLeft[i] === midRight[j]) {
          dp[i * stride + j] = dp[(i + 1) * stride + (j + 1)] + 1;
        } else {
          const down = dp[(i + 1) * stride + j];
          const right = dp[i * stride + (j + 1)];
          dp[i * stride + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midLeft[i] === midRight[j]) {
        ops.push({
          kind: "equal",
          line: midLeft[i],
          leftLine: prefixLen + i + 1,
          rightLine: prefixLen + j + 1,
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        ops.push({
          kind: "delete",
          line: midLeft[i],
          leftLine: prefixLen + i + 1,
          rightLine: prefixLen + j,
        });
        i++;
      } else {
        ops.push({
          kind: "insert",
          line: midRight[j],
          leftLine: prefixLen + i,
          rightLine: prefixLen + j + 1,
        });
        j++;
      }
    }
    while (i < n) {
      ops.push({
        kind: "delete",
        line: midLeft[i],
        leftLine: prefixLen + i + 1,
        rightLine: prefixLen + j,
      });
      i++;
    }
    while (j < m) {
      ops.push({
        kind: "insert",
        line: midRight[j],
        leftLine: prefixLen + i,
        rightLine: prefixLen + j + 1,
      });
      j++;
    }
  }

  for (let k = 0; k < suffixLen; k++) {
    const li = leftLines.length - suffixLen + k;
    const ri = rightLines.length - suffixLen + k;
    ops.push({
      kind: "equal",
      line: leftLines[li],
      leftLine: li + 1,
      rightLine: ri + 1,
    });
  }

  return ops;
}

function printUnifiedHunkDiff(
  leftContent: string,
  rightContent: string,
  context = 3,
): void {
  const ops = computeDiffOps(
    splitLinesForDiff(leftContent),
    splitLinesForDiff(rightContent),
  );
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind !== "equal") changedIndices.push(idx);
  }
  if (changedIndices.length === 0) return;

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = end;
    } else {
      ranges.push({ start, end });
    }
  }

  for (const range of ranges) {
    const slice = ops.slice(range.start, range.end + 1);
    const leftCount = slice.filter((op) => op.kind !== "insert").length;
    const rightCount = slice.filter((op) => op.kind !== "delete").length;
    const firstLeft = slice.find((op) => op.kind !== "insert");
    const firstRight = slice.find((op) => op.kind !== "delete");
    const leftStart =
      leftCount === 0 ? slice[0].leftLine : (firstLeft?.leftLine ?? 1);
    const rightStart =
      rightCount === 0 ? slice[0].rightLine : (firstRight?.rightLine ?? 1);
    console.log(
      `@@ -${leftStart},${leftCount} +${rightStart},${rightCount} @@`,
    );
    for (const op of slice) {
      const prefix =
        op.kind === "equal" ? " " : op.kind === "delete" ? "-" : "+";
      console.log(`${prefix}${op.line}`);
    }
  }
}

async function diffEnvironments(
  leftEnvName: string,
  rightEnvName: string,
  baseDir: string,
  projects?: readonly string[],
): Promise<boolean> {
  const leftArtifacts = await renderEnvironmentForDiff(
    leftEnvName,
    baseDir,
    projects,
  );
  const rightArtifacts = await renderEnvironmentForDiff(
    rightEnvName,
    baseDir,
    projects,
  );
  const artifactPaths = Array.from(
    new Set([...leftArtifacts.keys(), ...rightArtifacts.keys()]),
  ).sort((a, b) => a.localeCompare(b));
  let changed = false;

  for (const artifactPath of artifactPaths) {
    const leftContent = leftArtifacts.get(artifactPath);
    const rightContent = rightArtifacts.get(artifactPath);
    if (leftContent === rightContent) continue;

    changed = true;
    console.log(
      `--- ${leftContent === undefined ? "/dev/null" : `${leftEnvName}:${artifactPath}`}`,
    );
    console.log(
      `+++ ${rightContent === undefined ? "/dev/null" : `${rightEnvName}:${artifactPath}`}`,
    );
    if (leftContent !== undefined && rightContent !== undefined) {
      printUnifiedHunkDiff(leftContent, rightContent);
    } else {
      if (leftContent !== undefined) printDiffContent("-", leftContent);
      if (rightContent !== undefined) printDiffContent("+", rightContent);
    }
  }

  return changed;
}

async function checkEnvironments(
  baseDir: string,
  projects?: readonly string[],
): Promise<void> {
  const glob = new Glob("*.env.ts");
  const environmentNames: string[] = [];
  for await (const file of glob.scan(baseDir)) {
    environmentNames.push(file.replace(/\.env\.ts$/, ""));
  }
  environmentNames.sort((a, b) => a.localeCompare(b));

  if (environmentNames.length === 0) {
    throw new Error(`No environment files found in ${baseDir}`);
  }

  for (const envName of environmentNames) {
    const loaded = await loadEnvironmentForCli(envName, baseDir);

    try {
      const renderedFiles = renderEnv(loaded.config, {
        fileIndent: "  ",
        generatedAt: new Date(0),
        outputRoot: baseDir,
        projects,
        secrets: "redact",
        sourceModulePath: loaded.modulePath,
      });
      for (const renderedFile of renderedFiles) {
        await validateDestinationPath(baseDir, renderedFile.path);
      }
    } catch (error) {
      throw new Error(
        `${envName}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    console.log(`✓ ${envName}`);
  }

  console.log(
    `Checked ${environmentNames.length} environment${environmentNames.length === 1 ? "" : "s"}`,
  );
}

async function printProjects(baseDir: string) {
  // list all files in the baseDir with pattern *.env.ts
  const glob = new Glob("*.env.ts");
  const projects = Object.create(null) as Record<
    string,
    Record<string, { keys: Set<string>; files: Set<string> }>
  >;
  for await (const file of glob.scan(baseDir)) {
    const envName = file.replace(".env.ts", "");
    if (envName === "base") continue;
    const modPath = path.join(baseDir, file);

    // avoid warning from ark duplicate registry
    const warn = console.warn;
    console.warn = () => {};
    const mod = await import(modPath);
    console.warn = warn;

    // biome-ignore lint/suspicious/noExplicitAny: for dynamic import
    const envConfig: Prettify<ExportEnv<any>> = mod.config;
    if (!envConfig) {
      throw new Error(`No config found for ${envName}`);
    }

    // @ts-expect-error
    for (const config of envConfig.paths) {
      const projectName = config.project ?? "default";
      const currentProject =
        projects[projectName] ??
        (Object.create(null) as Record<
          string,
          { keys: Set<string>; files: Set<string> }
        >);
      const currentEnv = currentProject[envName] ?? {
        keys: new Set(),
        files: new Set(),
      };
      for (const key of config.keys) {
        currentEnv.keys.add(key);
      }
      currentEnv.files.add(config.file);
      for (const file of config.files ?? []) {
        currentEnv.files.add(file);
      }
      currentProject[envName] = currentEnv;
      projects[projectName] = currentProject;
    }
  }

  console.log("\nAvailable projects:");
  console.log("------------------");
  for (const [project, projectInfo] of Object.entries(projects)) {
    console.log(`\n${project}:`);
    for (const [envName, envInfo] of Object.entries(projectInfo)) {
      console.log(`  ${envName}:`);
      console.log(`  - Files: ${Array.from(envInfo.files).join(", ")}`);
      console.log(`    Keys:  ${Array.from(envInfo.keys).join(", ")}`);
    }
  }
}

function printHelp() {
  console.log(`
genenvs - Environment Configuration Generator

Usage:
  genenvs [command] [options] [arguments]

Commands:
  generate <env-name>    Generate environment configuration files
  check                  Validate all environment configurations
  diff <left> <right>    Compare two environments with secrets redacted
  manifest <env-name>    Print a deterministic JSON manifest (redacted by default)
  kubernetes <env-name>  Print Kubernetes ConfigMap and Secret YAML
  exec <env-name> -- <command...>
                         Run a command with generated environment variables
  init                   Initialize example environment files
  list                   List available projects
  help                   Show this help message

Options:
  --dry-run             Show what would be generated without writing files
  --allow-plaintext-secrets
                        Permit secret fields in generated or delivered output
  --cwd <path>          Change the working directory (default: current directory)
  --no-env-comments     Generate .env files without comments or headers
  --project <name>      Project name to filter environment files
  --rebase <path>       Output directory for generated files (default: same as input)
  --flat                Generate all files in the root of the output directory (requires --rebase)

Examples:
  genenvs init                          Initialize example environment files
  genenvs generate local                Generate local environment config
  genenvs check                         Validate every environment
  genenvs diff local prod               Compare local and prod safely
  genenvs manifest prod                 Print redacted artifacts as JSON
  genenvs manifest prod --allow-plaintext-secrets
                                         Print artifacts with plaintext secrets as JSON
  genenvs kubernetes prod --project api --allow-plaintext-secrets
                                         Print Kubernetes resources as YAML
  genenvs exec local --project api --allow-plaintext-secrets -- bun run start
                                         Run a command without writing env files
  genenvs generate prod --dry-run       Preview prod environment config
  genenvs generate prod --allow-plaintext-secrets  Write marked secrets
  genenvs generate local --cwd ./project Generate from specific directory
  genenvs generate local --rebase ./output  Generate files in output directory
  genenvs generate local --rebase ./out --flat  Generate all files in ./out directory
`);
}

function parseCliArgs(args: string[]): CliCommand {
  const options: CliOptions = {
    allowPlaintextSecrets: false,
    dryRun: false,
    cwd: process.cwd(),
    noEnvComments: false,
    projects: [],
    flat: false,
  };
  const command = args[0];
  const parsedArgs: string[] = [];

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (command === "exec" && arg === "--") {
      parsedArgs.push(...args.slice(i));
      break;
    }
    switch (arg) {
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--allow-plaintext-secrets":
        options.allowPlaintextSecrets = true;
        break;
      case "--cwd":
        i++;
        if (i >= args.length) {
          throw new Error("--cwd requires a directory path");
        }
        options.cwd = args[i];
        break;
      case "--no-env-comments":
        options.noEnvComments = true;
        break;
      case "--project":
        i++;
        if (i >= args.length) {
          throw new Error("--project requires project names");
        }
        // Support comma-separated values
        options.projects = args[i].split(",");
        break;
      case "--rebase":
        i++;
        if (i >= args.length) {
          throw new Error("--rebase requires a directory path");
        }
        options.rebase = args[i];
        break;
      case "--flat":
        options.flat = true;
        break;
      case "--help":
      case "-h":
        return { name: "help", description: "Show help", options, args: [] };
      default:
        parsedArgs.push(arg);
    }
  }

  // Validate that --flat is only used with --rebase
  if (options.flat && !options.rebase) {
    throw new Error("--flat can only be used with --rebase");
  }

  switch (command) {
    case "generate":
      if (parsedArgs.length !== 1) {
        throw new Error(
          "generate command requires exactly one argument: the environment name",
        );
      }
      return {
        name: "generate",
        description: "Generate environment configuration",
        options,
        args: parsedArgs,
      };
    case "check":
      if (parsedArgs.length !== 0) {
        throw new Error("check command requires no arguments");
      }
      return {
        name: "check",
        description: "Validate all environment configurations",
        options,
        args: [],
      };
    case "diff":
      if (parsedArgs.length !== 2) {
        throw new Error(
          "diff command requires exactly two arguments: the environment names",
        );
      }
      return {
        name: "diff",
        description: "Compare two environments with secrets redacted",
        options,
        args: parsedArgs,
      };
    case "manifest":
      if (parsedArgs.length !== 1) {
        throw new Error(
          "manifest command requires exactly one argument: the environment name",
        );
      }
      return {
        name: "manifest",
        description: "Print a deterministic redacted JSON manifest",
        options,
        args: parsedArgs,
      };
    case "kubernetes":
      if (parsedArgs.length !== 1) {
        throw new Error(
          "kubernetes command requires exactly one argument: the environment name",
        );
      }
      return {
        name: "kubernetes",
        description: "Print Kubernetes ConfigMap and Secret YAML",
        options,
        args: parsedArgs,
      };
    case "exec":
      if (
        parsedArgs.length < 3 ||
        parsedArgs[1] !== "--" ||
        parsedArgs[2].length === 0
      ) {
        throw new Error(
          "exec command requires an environment name and command: exec <env-name> -- <command...>",
        );
      }
      return {
        name: "exec",
        description: "Run a command with generated environment variables",
        options,
        args: parsedArgs,
      };
    case "list":
      // require no args
      if (parsedArgs.length !== 0) {
        throw new Error("list command requires no arguments");
      }
      return {
        name: "list",
        description: "List available projects",
        options,
        args: [],
      };
    case "init":
      // require no args
      if (parsedArgs.length !== 0) {
        throw new Error("init command requires no arguments");
      }
      return {
        name: "init",
        description: "Initialize example environment files",
        options,
        args: [],
      };
    case "help":
      return { name: "help", description: "Show help", options, args: [] };
    default:
      throw new Error(
        `Unknown command: ${command}\nUse 'genenvs help' to see available commands`,
      );
  }
}

/**
 * Initializes example environment files in the specified directory
 * @param cwd - Working directory where to create the env-examples folder
 * @throws Error if initialization fails or files already exist
 */
async function runInit(cwd: string, dryRun: boolean) {
  const examplesDir = path.join(cwd, "env-examples");

  try {
    const examplesStat = await lstat(examplesDir);
    if (examplesStat.isSymbolicLink()) {
      throw new Error(
        `Cannot initialize: ${examplesDir} must not be a symbolic link`,
      );
    }
    if (!examplesStat.isDirectory()) {
      throw new Error(`Cannot initialize: ${examplesDir} is not a directory`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  // Template files with comprehensive comments
  const baseEnvTemplate = `
// Welcome to genenvs! This file defines your base environment configuration.
// It establishes the schema for all your environment variables and provides
// default values. Other environment files (local.env.ts, prod.env.ts) will
// override these values as needed.

import { envVar, makeConfig, makeEnv, type } from "@atoc/genenvs";

// Define your database configuration schema
// Use arktype's type() function for runtime validation and TypeScript types
const DatabaseSchema = type({
  // Environment variables with defaults - envVar() reads from process.env
  host: type("string").default(envVar("DB_HOST", "localhost")),
  port: type("number.integer").default(envVar("DB_PORT", 5432)),
  name: type("string").default(envVar("DB_NAME", "myapp")),
});

// Define your complete application schema
// This validates all configuration at runtime
export const AppSchema = type({
  env: "string",           // Current environment name
  debug: "boolean",        // Debug mode flag
  port: type("number.integer").default(3000),  // Server port
  database: DatabaseSchema, // Nested database configuration
});

// Create the base environment with default values
// This serves as the foundation for all other environments
export const baseEnv = makeEnv(AppSchema, {
  env: "base",
  debug: false,  // Production defaults
  database: {},  // Use all defaults from schema
});

// Configure how and where to export environment files
// This defines the output format, location, and which config to export
export const config = makeConfig(baseEnv, {
  file: ".env",           // Output filename
  dirs: ["."],            // Generate beside these configuration files
  keys: [".database"],  // Which parts of config to export (dot notation)
  header: "Generated by genenvs - edit the .env.ts files, not this .env file!"
});
`;

  const localEnvTemplate = `// Local development environment configuration
// This file shows how to override base settings for local development.
// Only specify what's different from the base configuration.

import { makeEnv } from "@atoc/genenvs";
import { baseEnv, AppSchema, config } from "./base.env";

// Create local environment by extending base with overrides
// Only the overridden values need to be specified
export const localEnv = makeEnv(AppSchema, baseEnv, {
  env: "local",           // Environment identifier
  debug: true,            // Enable debug mode for development
  database: { 
    port: 5433            // Use different port for local DB
  }
  // Note: host and name inherit from base.env.ts defaults
});

// Update the config to use local environment
// This makes 'genenvs generate local' work with these settings
config.setEnv(localEnv);
export { config };
`;

  const prodEnvTemplate = `// Production environment configuration
// This demonstrates production-ready overrides with secure defaults.
// Never commit sensitive values - use environment variables instead.

import { envVar, makeEnv } from "@atoc/genenvs";
import { baseEnv, AppSchema, config } from "./base.env";

// Production environment with secure, production-ready settings
export const prodEnv = makeEnv(AppSchema, baseEnv, {
  env: "production",
  debug: false,           // Never debug in production
  database: {
    host: envVar("DB_HOST", "prod-db.example.com")(),  // External DB host
    port: 5432,            // Standard production port
    name: envVar("DB_NAME", "myapp_prod")(),           // Production database
  }
});

// Apply production config
config.setEnv(prodEnv);
export { config };
`;

  const readmeTemplate = `# Genenvs Environment Examples

This directory contains example environment configurations generated by \`genenvs init\`. These files demonstrate how to use genenvs for type-safe environment variable management.

## 📁 Files Overview

### \`base.env.ts\`
- **Purpose**: Defines your base environment schema and default values
- **Key Concepts**:
  - Schema definition with arktype
  - Environment variable integration with \`envVar()\`
  - Base configuration that other environments extend

### \`local.env.ts\`
- **Purpose**: Local development environment overrides
- **Key Concepts**:
  - Environment inheritance from base
  - Minimal overrides (only what's different)
  - Development-specific settings (debug mode, local ports)

### \`prod.env.ts\`
- **Purpose**: Production environment configuration
- **Key Concepts**:
  - Production-ready settings
  - Environment variable usage for secrets
  - Security best practices

### \`.env.example\`
- **Purpose**: Template showing required environment variables
- **Usage**: Copy to \`.env\` and fill in actual values

## 📖 Learn More

For comprehensive documentation including:
- Advanced schema patterns
- Multiple output formats (YAML, TOML, JS)
- CLI options and workflows
- Best practices and troubleshooting

Visit the [main README](https://git-lab.atouchofcode.com/pub/libs/js/tree/main/packages/genenvs/README.md) or run \`genenvs help\`.

## 🚀 Quick Start

1. **Customize the schemas** in \`base.env.ts\` to match your application
2. **Adjust environment overrides** in \`local.env.ts\` and \`prod.env.ts\`
3. **Generate configurations**:
   \`\`\`bash
   genenvs generate local    # For development
   genenvs generate prod     # For production
   \`\`\`

## ⚠️ Important Notes

- **Don't edit generated \`.env\` files** - they get overwritten
- **Use environment variables** for sensitive data in production
- **Commit \`.env.ts\` files** but never \`.env\` files
- **Test configurations** with \`genenvs generate <env> --dry-run\`
`;

  // Write template files
  const files = [
    { name: "base.env.ts", content: baseEnvTemplate },
    { name: "local.env.ts", content: localEnvTemplate },
    { name: "prod.env.ts", content: prodEnvTemplate },
    { name: "README.md", content: readmeTemplate },
  ];

  for (const file of files) {
    const filePath = path.join(examplesDir, file.name);
    try {
      await lstat(filePath);
      throw new Error(`Cannot initialize: ${filePath} already exists`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  if (dryRun) {
    console.log(`Would create genenvs examples in: ${examplesDir}`);
    return;
  }

  await mkdir(examplesDir, { recursive: true });
  console.log(`📁 Created directory: ${examplesDir}`);

  for (const file of files) {
    const filePath = path.join(examplesDir, file.name);
    await Bun.write(filePath, file.content);
    console.log(`📄 Created: ${filePath}`);
  }

  console.log(`\n✅ Successfully initialized genenvs examples!`);
  console.log(`\n🚀 Next steps:`);
  console.log(`   cd ${examplesDir}`);
  console.log(`   genenvs generate local    # Test local configuration`);
  console.log(`   genenvs generate prod     # Test production configuration`);
  console.log(
    `\n💡 Customize the *.env.ts files, rename the ${examplesDir}  to match your application needs.`,
  );
}

/**
 * Validates and resolves a directory path
 * @param dir - Directory path to validate
 * @returns Absolute path to the directory
 * @throws Error if directory is invalid
 */
async function validateDirectory(dir: string): Promise<string> {
  const absPath = path.resolve(dir);
  try {
    const stat = await Bun.file(absPath).stat();
    if (!stat.isDirectory()) {
      throw new Error(`Path is not a directory: ${dir}`);
    }
    return absPath;
  } catch (error) {
    if (error instanceof Error) {
      throw error;
    }
    throw new Error(`Invalid directory path: ${dir}`);
  }
}

async function runCli() {
  try {
    const args = process.argv.slice(2);
    if (args.length === 0) {
      printHelp();
      process.exit(1);
    }

    const command = parseCliArgs(args);

    // Validate and change directory if --cwd is specified
    if (command.options.cwd !== process.cwd()) {
      const targetDir = await validateDirectory(command.options.cwd);
      process.chdir(targetDir);
      command.options.cwd = targetDir;
      if (
        command.name !== "manifest" &&
        command.name !== "kubernetes" &&
        command.name !== "exec"
      ) {
        console.log(`Changed working directory to: ${targetDir}`);
      }
    }

    // Validate rebase directory if specified
    if (command.name === "generate" && command.options.rebase) {
      // get absolute path
      const rebaseDir = path.resolve(command.options.rebase);

      // Reject existing files, but let generation create directories only after
      // the complete export plan has passed validation.
      try {
        const rebaseStat = await stat(rebaseDir);
        if (!rebaseStat.isDirectory()) {
          throw new Error(`Path is not a directory: ${command.options.rebase}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      const envDir = command.options.flat
        ? rebaseDir
        : path.join(rebaseDir, ".envs");
      command.options.rebase = envDir;
      console.log(`Output directory set to: ${envDir}`);
    }

    switch (command.name) {
      case "help":
        printHelp();
        break;
      case "generate":
        {
          const baseDir = command.options.rebase ?? process.cwd();
          await generateEnvByName(
            command.options.dryRun,
            command.args[0],
            baseDir,
            command.options.noEnvComments,
            command.options.projects,
            command.options.flat,
            command.options.allowPlaintextSecrets,
          );
        }
        break;
      case "check":
        await checkEnvironments(process.cwd(), command.options.projects);
        break;
      case "diff":
        if (
          await diffEnvironments(
            command.args[0],
            command.args[1],
            process.cwd(),
            command.options.projects,
          )
        ) {
          process.exitCode = 1;
        }
        break;
      case "manifest":
        await printEnvironmentManifest(
          command.args[0],
          process.cwd(),
          command.options.projects,
          command.options.allowPlaintextSecrets,
        );
        break;
      case "kubernetes":
        await printKubernetesResources(
          command.args[0],
          process.cwd(),
          command.options.projects,
          command.options.allowPlaintextSecrets,
        );
        break;
      case "exec":
        process.exitCode = await executeWithEnvironment(
          command.args[0],
          command.args.slice(2),
          process.cwd(),
          command.options.projects,
          command.options.allowPlaintextSecrets,
        );
        break;
      case "list":
        printProjects(process.cwd());
        break;
      case "init":
        await runInit(command.options.cwd, command.options.dryRun);
        break;
    }
  } catch (error) {
    console.error(
      "Error:",
      error instanceof Error ? error.message : String(error),
    );
    process.exit(1);
  }
}

if (import.meta.main) {
  runCli();
}
