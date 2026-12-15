import { ArkErrors } from "arktype";
import type {
  DeepPartialReadonly,
  DotPaths,
  ExportConfig,
  ExportEnv,
  ExportEnvSchema,
  Field,
  Prettify,
  SchemaNode,
  SchemaValidator,
} from "./types";

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneValue<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (seen.has(value)) return seen.get(value) as T;

  if (Array.isArray(value)) {
    const arr: unknown[] = [];
    seen.set(value, arr);
    for (const item of value) {
      arr.push(cloneValue(item, seen));
    }
    return arr as T;
  }

  if (isPlainObject(value)) {
    const out: Record<string, unknown> =
      Object.getPrototypeOf(value) === null ? Object.create(null) : {};
    seen.set(value, out);
    for (const [key, child] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(key)) continue;
      out[key] = cloneValue(child, seen);
    }
    return out as T;
  }

  return value;
}

function mergeObjects(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  seen = new WeakSet<object>(),
): Record<string, unknown> {
  if (seen.has(source)) return target;
  seen.add(source);
  try {
    for (const [key, srcVal] of Object.entries(source)) {
      if (UNSAFE_KEYS.has(key) || srcVal === undefined) continue;
      if (Array.isArray(srcVal)) {
        target[key] = cloneValue(srcVal);
      } else if (isPlainObject(srcVal)) {
        const existing = target[key];
        if (isPlainObject(existing)) {
          mergeObjects(existing, srcVal, seen);
        } else {
          target[key] = mergeObjects({}, srcVal, seen);
        }
      } else if (srcVal instanceof Date) {
        target[key] = new Date(srcVal.getTime());
      } else {
        target[key] = srcVal;
      }
    }
    return target;
  } finally {
    seen.delete(source);
  }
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

function buildExportEnv<T extends ExportEnvSchema>(
  currentEnv: T,
  currentPaths: Prettify<ExportConfig<DotPaths<T>>>[],
): Prettify<ExportEnv<T>> {
  const clonedPaths = currentPaths.map((config) => ({
    ...config,
    dirs: [...config.dirs],
    keys: [...config.keys],
  }));

  const r: Prettify<ExportEnv<T>> = {
    env: currentEnv,
    paths: clonedPaths,
    withEnv(nextEnv) {
      return buildExportEnv(nextEnv, clonedPaths);
    },
    setEnv(nextEnv) {
      r.env = nextEnv;
    },
  };

  return r;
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

  return buildExportEnv(env, paths);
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
  schema: SchemaValidator<T>,
  a: DeepPartialReadonly<T>,
  ...rest: DeepPartialReadonly<T>[]
): Prettify<Readonly<T & ExportEnvSchema>> {
  let tmp: typeof a;
  try {
    tmp = structuredClone(a);
  } catch (_error) {
    tmp = cloneValue(a);
  }
  delete (tmp as Record<string, unknown>).$schema;

  for (const b of rest) {
    if (isPlainObject(b)) {
      mergeObjects(tmp as Record<string, unknown>, b);
    }
  }
  delete (tmp as Record<string, unknown>).$schema;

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
export function getValueFromPath(o: unknown, paths: string[]): unknown {
  let p = o;

  while (paths.length > 0) {
    const pathSegment = paths.shift();
    if (pathSegment === "" || pathSegment === undefined) continue;
    if (p instanceof Object && Object.hasOwn(p, pathSegment)) {
      p = (p as { [key: string]: unknown })[pathSegment];
      continue;
    }
    throw new Error(`path segment <${pathSegment}> not found`);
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

export function getSchemaDescriptions(schema: {
  json?: SchemaNode;
  configure?: () => { json: SchemaNode };
}) {
  const descriptions: Record<
    string,
    { description: string; secret: boolean; sourceEnv?: string }
  > = {};
  const rootJson = schema.json ?? schema.configure?.().json;
  if (!rootJson) return descriptions;
  const seen = new WeakSet<object>();

  function processFields(fields: Field[], prefix: string) {
    for (const field of fields) {
      const fullKey = prefix ? `${prefix}.${field.key}` : field.key;
      processNode(field.value, fullKey);
    }
  }

  function processNode(node: unknown, currentPath: string): void {
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);

    try {
      if (Array.isArray(node)) {
        for (const child of node) processNode(child, currentPath);
        return;
      }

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
        const sourceEnv =
          (typeof meta === "object" &&
          typeof meta.sourceEnv === "string" &&
          meta.sourceEnv.length > 0
            ? meta.sourceEnv
            : undefined) ?? previous?.sourceEnv;
        descriptions[currentPath] = {
          description,
          secret,
          ...(sourceEnv ? { sourceEnv } : {}),
        };
      }

      processFields(schemaNode.required ?? [], currentPath);
      processFields(schemaNode.optional ?? [], currentPath);

      for (const [key, child] of Object.entries(schemaNode)) {
        if (["meta", "required", "optional"].includes(key)) continue;
        processNode(child, currentPath);
      }
    } finally {
      seen.delete(node);
    }
  }

  processNode(rootJson, "");
  return descriptions;
}
