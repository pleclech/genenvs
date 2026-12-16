import { ArkErrors } from "arktype";
import { isMissingSecret } from "./secrets";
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

function isArkErrors(value: unknown): value is ArkErrors {
  if (value instanceof ArkErrors) return true;
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    (value as { " arkKind"?: unknown })[" arkKind"] === "errors" &&
    Symbol.iterator in value
  );
}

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
  if (char.length === 0) return str;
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
  if (char.length === 0) return str;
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
type ArkPropDescriptor = {
  key: PropertyKey;
  value?: unknown;
  default?: unknown;
};

type MissingSecretEntry = {
  path: readonly PropertyKey[];
  value: string;
};

function pathsEqual(
  left: readonly PropertyKey[],
  right: readonly PropertyKey[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (String(left[i]) !== String(right[i])) return false;
  }
  return true;
}

function hasMissingPrefix(
  missingEntries: readonly MissingSecretEntry[],
  prefix: readonly PropertyKey[],
): boolean {
  return missingEntries.some(
    (entry) =>
      prefix.length <= entry.path.length &&
      pathsEqual(entry.path.slice(0, prefix.length), prefix),
  );
}

function tryValidateExistingValue(
  schemaNode: unknown,
  value: unknown,
  path: readonly PropertyKey[],
  missingEntries: readonly MissingSecretEntry[],
): { ok: true; value: unknown } | { ok: false } {
  if (
    hasMissingPrefix(missingEntries, path) ||
    typeof schemaNode !== "function"
  ) {
    return { ok: false };
  }
  const validated = (schemaNode as (candidate: unknown) => unknown)(
    cloneValue(value),
  );
  if (isArkErrors(validated)) {
    return { ok: false };
  }
  return { ok: true, value: validated };
}

function resolveSchemaAlias(schemaNode: unknown): unknown {
  let current = schemaNode;
  const seen = new WeakSet<object>();
  while (
    current &&
    (typeof current === "object" || typeof current === "function") &&
    !seen.has(current as object)
  ) {
    seen.add(current as object);
    const asAlias = current as {
      kind?: string;
      resolution?: unknown;
      internal?: { kind?: string; resolution?: unknown };
    };
    const kind = asAlias.kind ?? asAlias.internal?.kind;
    if (kind !== "alias") break;
    const next = asAlias.resolution ?? asAlias.internal?.resolution;
    if (!next) break;
    current = next;
  }
  return current;
}

function getSafeProps(
  schemaNode: unknown,
): readonly ArkPropDescriptor[] | undefined {
  try {
    const props = (
      schemaNode as { props?: readonly ArkPropDescriptor[] } | null
    )?.props;
    return Array.isArray(props) ? props : undefined;
  } catch {
    return undefined;
  }
}

function getSchemaBranches(
  schemaNode: unknown,
): readonly unknown[] | undefined {
  const internalBranches = (
    schemaNode as { internal?: { branches?: readonly unknown[] } } | null
  )?.internal?.branches;
  if (Array.isArray(internalBranches) && internalBranches.length > 1) {
    return internalBranches;
  }
  return undefined;
}

type SchemaFieldMeta = {
  description: string;
  secret: boolean;
  sourceEnv?: string;
};

type RuntimeStructure = {
  index?: ReadonlyArray<{
    signature?: {
      json?: { pattern?: unknown };
      pattern?: unknown;
    };
    value?: unknown;
  }>;
  sequence?: {
    prefix?: readonly unknown[];
    variadic?: unknown;
  };
};

function hasSchemaMetaFields(rawMeta: unknown): boolean {
  if (typeof rawMeta === "string") return true;
  if (!rawMeta || typeof rawMeta !== "object") return false;
  const obj = rawMeta as {
    description?: unknown;
    secret?: unknown;
    sourceEnv?: unknown;
  };
  return (
    typeof obj.description === "string" ||
    obj.secret === true ||
    (typeof obj.sourceEnv === "string" && obj.sourceEnv.length > 0)
  );
}

function mergeSchemaFieldMeta(
  previous: SchemaFieldMeta | undefined,
  rawMeta: unknown,
): SchemaFieldMeta | undefined {
  if (rawMeta === undefined || (!previous && !hasSchemaMetaFields(rawMeta))) {
    return previous;
  }
  const description =
    typeof rawMeta === "string"
      ? rawMeta || previous?.description || ""
      : rawMeta &&
          typeof rawMeta === "object" &&
          typeof (rawMeta as { description?: unknown }).description === "string"
        ? (rawMeta as { description: string }).description ||
          previous?.description ||
          ""
        : previous?.description || "";
  const secret =
    previous?.secret === true ||
    (rawMeta !== null &&
      typeof rawMeta === "object" &&
      (rawMeta as { secret?: unknown }).secret === true);
  const sourceEnv =
    (rawMeta !== null &&
    typeof rawMeta === "object" &&
    typeof (rawMeta as { sourceEnv?: unknown }).sourceEnv === "string" &&
    (rawMeta as { sourceEnv: string }).sourceEnv.length > 0
      ? (rawMeta as { sourceEnv: string }).sourceEnv
      : undefined) ?? previous?.sourceEnv;
  return {
    description,
    secret,
    ...(sourceEnv ? { sourceEnv } : {}),
  };
}

function getRawSchemaNodeMeta(schemaNode: unknown): unknown {
  const raw = schemaNode as {
    meta?: unknown;
    internal?: { meta?: unknown };
  } | null;
  return raw?.meta ?? raw?.internal?.meta;
}

function resolveSchemaAliasWithMeta(schemaNode: unknown): {
  resolved: unknown;
  meta: SchemaFieldMeta | undefined;
} {
  let current = schemaNode;
  let mergedMeta = mergeSchemaFieldMeta(
    undefined,
    getRawSchemaNodeMeta(current),
  );
  const seen = new WeakSet<object>();
  while (
    current &&
    (typeof current === "object" || typeof current === "function") &&
    !seen.has(current as object)
  ) {
    seen.add(current as object);
    const asAlias = current as {
      kind?: string;
      resolution?: unknown;
      internal?: { kind?: string; resolution?: unknown };
    };
    const kind = asAlias.kind ?? asAlias.internal?.kind;
    if (kind !== "alias") break;
    const next = asAlias.resolution ?? asAlias.internal?.resolution;
    if (!next) break;
    current = next;
    mergedMeta = mergeSchemaFieldMeta(
      mergedMeta,
      getRawSchemaNodeMeta(current),
    );
  }
  return { resolved: current, meta: mergedMeta };
}

function hasRuntimeSchemaAst(schemaNode: unknown): boolean {
  const { resolved } = resolveSchemaAliasWithMeta(schemaNode);
  if (
    !resolved ||
    (typeof resolved !== "object" && typeof resolved !== "function")
  ) {
    return false;
  }
  const candidate = resolved as {
    kind?: unknown;
    internal?: unknown;
    structure?: unknown;
  };
  return (
    candidate.internal !== undefined ||
    candidate.structure !== undefined ||
    typeof candidate.kind === "string"
  );
}

function getRuntimeStructure(
  schemaNode: unknown,
): RuntimeStructure | undefined {
  if (
    !schemaNode ||
    (typeof schemaNode !== "object" && typeof schemaNode !== "function")
  ) {
    return undefined;
  }
  const candidate = schemaNode as {
    structure?: unknown;
    internal?: { structure?: unknown };
  };
  const structure = candidate.structure ?? candidate.internal?.structure;
  if (
    !structure ||
    (typeof structure !== "object" && typeof structure !== "function")
  ) {
    return undefined;
  }
  return structure as RuntimeStructure;
}

function getSchemaNodeMeta(
  schemaNode: unknown,
): { description?: string; secret?: boolean; sourceEnv?: string } | undefined {
  const raw = schemaNode as {
    meta?:
      | string
      | { description?: string; secret?: boolean; sourceEnv?: string };
    internal?: {
      meta?:
        | string
        | { description?: string; secret?: boolean; sourceEnv?: string };
    };
  } | null;
  const meta = raw?.meta ?? raw?.internal?.meta;
  if (typeof meta === "string") {
    return { description: meta };
  }
  if (meta && typeof meta === "object") {
    return meta;
  }
  return undefined;
}

function selectMatchingBranch(
  branches: readonly unknown[],
  value: unknown,
): unknown {
  let missingSecretBranch: unknown;
  for (const branch of branches) {
    if (typeof branch !== "function") continue;
    const outcome = (branch as (candidate: unknown) => unknown)(
      cloneValue(value),
    );
    if (!isArkErrors(outcome)) {
      return branch;
    }
    const errs = Array.from(
      outcome as Iterable<{ path?: readonly PropertyKey[]; data?: unknown }>,
    );
    const hasOnlyMissingSecrets =
      errs.length > 0 && errs.every((err) => isMissingSecret(err.data));
    if (hasOnlyMissingSecrets && missingSecretBranch === undefined) {
      missingSecretBranch = branch;
    }
  }
  return missingSecretBranch;
}

function setMissingSecretAtPath(
  root: unknown,
  segments: readonly PropertyKey[],
  value: unknown,
): void {
  if (segments.length === 0 || (!isPlainObject(root) && !Array.isArray(root))) {
    return;
  }
  let cursor: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (Array.isArray(cursor) && typeof seg === "number") {
      cursor = cursor[seg];
      continue;
    }
    if (isPlainObject(cursor)) {
      const key = String(seg);
      if (UNSAFE_KEYS.has(key)) return;
      cursor = cursor[key];
      continue;
    }
    return;
  }
  const leaf = segments[segments.length - 1];
  if (Array.isArray(cursor) && typeof leaf === "number") {
    cursor[leaf] = value;
  } else if (isPlainObject(cursor)) {
    const leafKey = String(leaf);
    if (!UNSAFE_KEYS.has(leafKey)) {
      cursor[leafKey] = value;
    }
  }
}

function populateContainerDefaults(
  schemaNode: unknown,
  target: unknown,
  currentPath: readonly PropertyKey[],
  missingEntries: readonly MissingSecretEntry[],
  pairSeen = new WeakMap<object, WeakSet<object>>(),
): unknown {
  if (
    !schemaNode ||
    (typeof schemaNode !== "object" && typeof schemaNode !== "function")
  ) {
    return target;
  }
  const resolved = resolveSchemaAlias(schemaNode);
  if (
    !resolved ||
    (typeof resolved !== "object" && typeof resolved !== "function")
  ) {
    return target;
  }

  let seenForSchema: WeakSet<object> | undefined;
  const schemaObj = resolved as object;
  if (target && typeof target === "object") {
    seenForSchema = pairSeen.get(schemaObj);
    if (!seenForSchema) {
      seenForSchema = new WeakSet<object>();
      pairSeen.set(schemaObj, seenForSchema);
    }
    if (seenForSchema.has(target as object)) return target;
    seenForSchema.add(target as object);
  }

  try {
    const branches = getSchemaBranches(resolved);
    if (branches) {
      const matched = selectMatchingBranch(branches, target);
      if (matched) {
        return populateContainerDefaults(
          matched,
          target,
          currentPath,
          missingEntries,
          pairSeen,
        );
      }
      return target;
    }

    const resolvedKind =
      (resolved as { kind?: unknown; internal?: { kind?: unknown } }).kind ??
      (resolved as { internal?: { kind?: unknown } }).internal?.kind;
    const morphs =
      (
        resolved as {
          morphs?: readonly unknown[];
          internal?: { morphs?: readonly unknown[] };
        }
      ).morphs ??
      (resolved as { internal?: { morphs?: readonly unknown[] } }).internal
        ?.morphs;
    const morphSource =
      resolvedKind === "morph"
        ? Array.isArray(morphs) && hasRuntimeSchemaAst(morphs[0])
          ? morphs[0]
          : (resolved as { in?: unknown }).in
        : undefined;
    if (morphSource && morphSource !== resolved) {
      let current = populateContainerDefaults(
        morphSource,
        target,
        currentPath,
        missingEntries,
        pairSeen,
      );
      if (Array.isArray(morphs) && morphs.length > 1) {
        for (const step of morphs.slice(1)) {
          if (typeof step !== "function") continue;
          try {
            const next = (step as (val: unknown) => unknown)(
              cloneValue(current),
            );
            if (!isArkErrors(next)) {
              current = next;
            }
          } catch {
            // Skip transform steps that cannot evaluate with missing-secret markers.
          }
        }
      }
      return current;
    }

    if (Array.isArray(target)) {
      const seq = (
        resolved as {
          internal?: {
            structure?: {
              sequence?: {
                prefix?: readonly unknown[];
                variadic?: unknown;
              };
            };
          };
        }
      ).internal?.structure?.sequence;
      if (!seq) return target;
      for (let i = 0; i < target.length; i++) {
        const elementSchema = seq.prefix?.[i] ?? seq.variadic;
        if (!elementSchema) continue;
        const nextPath = [...currentPath, i];
        const missingMatch = missingEntries.find((entry) =>
          pathsEqual(entry.path, nextPath),
        );
        if (missingMatch) {
          target[i] = missingMatch.value;
          continue;
        }
        const validated = tryValidateExistingValue(
          elementSchema,
          target[i],
          nextPath,
          missingEntries,
        );
        if (validated.ok) {
          target[i] = validated.value;
          continue;
        }
        target[i] = populateContainerDefaults(
          elementSchema,
          target[i],
          nextPath,
          missingEntries,
          pairSeen,
        );
      }
      return target;
    }

    if (!isPlainObject(target)) return target;

    const props = getSafeProps(resolved);
    const declaredKeys = new Set<string>();
    if (props) {
      for (const prop of props) {
        const propKey = String(prop.key);
        declaredKeys.add(propKey);
        if (UNSAFE_KEYS.has(propKey)) continue;
        const nextPath = [...currentPath, propKey];
        const missingMatch = missingEntries.find((entry) =>
          pathsEqual(entry.path, nextPath),
        );
        if (missingMatch) {
          target[propKey] = missingMatch.value;
          continue;
        }

        const existing = target[propKey];
        if (existing === undefined && prop.default !== undefined) {
          const defVal = cloneValue(
            typeof prop.default === "function"
              ? (prop.default as () => unknown)()
              : prop.default,
          );
          if (isMissingSecret(defVal)) {
            target[propKey] = defVal;
            continue;
          }
          if (typeof prop.value === "function") {
            const validated = (prop.value as (value: unknown) => unknown)(
              defVal,
            );
            if (isArkErrors(validated)) {
              const innerErrors = Array.from(
                validated as Iterable<{
                  path?: readonly PropertyKey[];
                  data?: unknown;
                  message: string;
                }>,
              );
              const nestedMissing: MissingSecretEntry[] = [];
              const nestedRealErrors: string[] = [];
              for (const innerErr of innerErrors) {
                if (
                  Array.isArray(innerErr.path) &&
                  isMissingSecret(innerErr.data)
                ) {
                  nestedMissing.push({
                    path: [...nextPath, ...innerErr.path],
                    value: innerErr.data,
                  });
                } else {
                  nestedRealErrors.push(innerErr.message);
                }
              }
              if (nestedMissing.length === 0 || nestedRealErrors.length > 0) {
                throw new Error(validated.summary);
              }
              const populatedDef = populateContainerDefaults(
                prop.value,
                defVal,
                nextPath,
                [...missingEntries, ...nestedMissing],
                pairSeen,
              );
              for (const innerMissing of innerErrors) {
                if (
                  Array.isArray(innerMissing.path) &&
                  innerMissing.path.length > 0 &&
                  isMissingSecret(innerMissing.data)
                ) {
                  setMissingSecretAtPath(
                    populatedDef,
                    innerMissing.path,
                    innerMissing.data,
                  );
                }
              }
              target[propKey] = populatedDef;
              continue;
            }
            target[propKey] = validated;
          } else {
            target[propKey] = defVal;
          }
          continue;
        }

        if (existing !== undefined && prop.value) {
          const validated = tryValidateExistingValue(
            prop.value,
            existing,
            nextPath,
            missingEntries,
          );
          if (validated.ok) {
            target[propKey] = validated.value;
            continue;
          }
          target[propKey] = populateContainerDefaults(
            prop.value,
            existing,
            nextPath,
            missingEntries,
            pairSeen,
          );
        }
      }
    }

    const indexEntries = (
      resolved as {
        internal?: {
          structure?: {
            index?: ReadonlyArray<{
              signature?: { allows?: (k: string) => boolean };
              value?: unknown;
            }>;
          };
        };
      }
    ).internal?.structure?.index;
    if (Array.isArray(indexEntries)) {
      for (const [entryKey, entryVal] of Object.entries(target)) {
        if (declaredKeys.has(entryKey) || UNSAFE_KEYS.has(entryKey)) continue;
        const matchedIndex = indexEntries.find((entry) =>
          typeof entry.signature?.allows === "function"
            ? entry.signature.allows(entryKey)
            : true,
        );
        if (!matchedIndex?.value) continue;
        const nextPath = [...currentPath, entryKey];
        const missingMatch = missingEntries.find((entry) =>
          pathsEqual(entry.path, nextPath),
        );
        if (missingMatch) {
          target[entryKey] = missingMatch.value;
          continue;
        }
        const validated = tryValidateExistingValue(
          matchedIndex.value,
          entryVal,
          nextPath,
          missingEntries,
        );
        if (validated.ok) {
          target[entryKey] = validated.value;
          continue;
        }
        target[entryKey] = populateContainerDefaults(
          matchedIndex.value,
          entryVal,
          nextPath,
          missingEntries,
          pairSeen,
        );
      }
    }
    return target;
  } finally {
    seenForSchema?.delete(target as object);
  }
}

export function makeEnv<T extends Record<string, unknown>>(
  schema: SchemaValidator<T>,
  a: DeepPartialReadonly<T>,
  ...rest: DeepPartialReadonly<T>[]
): Prettify<Readonly<T & ExportEnvSchema>> {
  const tmp = cloneValue(a);
  if (isPlainObject(tmp)) {
    const mutableTmp = tmp as Record<string, unknown>;
    delete mutableTmp.$schema;

    for (const b of rest) {
      if (isPlainObject(b)) {
        mergeObjects(mutableTmp, b);
      }
    }
    delete mutableTmp.$schema;
  }

  const res = schema(tmp);
  if (isArkErrors(res)) {
    const errors = Array.from(
      res as Iterable<{
        path?: readonly PropertyKey[];
        data?: unknown;
        message: string;
      }>,
    );
    const missingSecretErrors: MissingSecretEntry[] = [];
    const realErrors: string[] = [];

    for (const err of errors) {
      if (
        Array.isArray(err.path) &&
        err.path.length > 0 &&
        isMissingSecret(err.data)
      ) {
        missingSecretErrors.push({ path: err.path, value: err.data });
      } else {
        realErrors.push(err.message);
      }
    }

    if (missingSecretErrors.length === 0) {
      throw new Error(res.summary);
    }
    if (realErrors.length > 0) {
      throw new Error(realErrors.join("\n"));
    }

    const populated = populateContainerDefaults(
      schema,
      tmp as Record<string, unknown>,
      [],
      missingSecretErrors,
    );
    const recovered = isPlainObject(populated) ? populated : tmp;
    for (const entry of missingSecretErrors) {
      setMissingSecretAtPath(recovered, entry.path, entry.value);
    }
    const result = recovered as T & { $schema: typeof schema };
    result.$schema = schema;
    return result as Prettify<Readonly<T & ExportEnvSchema>>;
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
    if (typeof p === "object" && p !== null && Object.hasOwn(p, pathSegment)) {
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
  const descriptions = Object.create(null) as Record<string, SchemaFieldMeta>;
  const recordMeta = (pathKey: string, rawMeta: unknown) => {
    if (!pathKey) return;
    const merged = mergeSchemaFieldMeta(
      Object.hasOwn(descriptions, pathKey) ? descriptions[pathKey] : undefined,
      rawMeta,
    );
    if (merged) {
      descriptions[pathKey] = merged;
    }
  };

  const rootJson = schema.json ?? schema.configure?.().json;
  if (rootJson) {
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
        recordMeta(currentPath, schemaNode.meta);

        processFields(schemaNode.required ?? [], currentPath);
        processFields(schemaNode.optional ?? [], currentPath);

        for (const [key, child] of Object.entries(schemaNode)) {
          if (["meta", "required", "optional", "index"].includes(key)) continue;
          processNode(child, currentPath);
        }
      } finally {
        seen.delete(node);
      }
    }

    processNode(rootJson, "");
  }

  if (hasRuntimeSchemaAst(schema)) {
    const active = new WeakSet<object>();

    function processRuntimeNode(node: unknown, currentPath: string): void {
      const { resolved, meta } = resolveSchemaAliasWithMeta(node);
      if (
        !resolved ||
        (typeof resolved !== "object" && typeof resolved !== "function")
      ) {
        return;
      }
      const resolvedObj = resolved as object;
      if (active.has(resolvedObj)) return;
      active.add(resolvedObj);

      try {
        recordMeta(currentPath, meta);

        const branches = getSchemaBranches(resolved);
        if (branches) {
          for (const branch of branches) {
            processRuntimeNode(branch, currentPath);
          }
          return;
        }

        const morph = resolved as {
          in?: unknown;
          out?: unknown;
        };
        if (morph.in && morph.in !== resolved) {
          processRuntimeNode(morph.in, currentPath);
        }
        if (
          morph.out &&
          morph.out !== resolved &&
          hasRuntimeSchemaAst(morph.out)
        ) {
          processRuntimeNode(morph.out, currentPath);
        }

        const structure = getRuntimeStructure(resolved);
        if (structure?.sequence) {
          for (const elem of structure.sequence.prefix ?? []) {
            processRuntimeNode(elem, currentPath);
          }
          if (structure.sequence.variadic) {
            processRuntimeNode(structure.sequence.variadic, currentPath);
          }
        }

        const props = getSafeProps(resolved);
        if (props) {
          for (const prop of props) {
            if (typeof prop.key !== "string" || UNSAFE_KEYS.has(prop.key)) {
              continue;
            }
            const nextPath = currentPath
              ? `${currentPath}.${prop.key}`
              : prop.key;
            processRuntimeNode(prop.value, nextPath);
          }
        }
      } finally {
        active.delete(resolvedObj);
      }
    }

    processRuntimeNode(schema, "");
  }

  return descriptions;
}

export type SchemaIndexSecretRule = {
  parentPath: string;
  rawPattern?: string;
  regex?: RegExp;
  declaredKeys: ReadonlySet<string>;
  secret: boolean;
  description: string;
  sourceEnv?: string;
  nestedSecretSubpaths: readonly string[];
  nestedUnderIndex?: boolean;
  indexNesting?: number;
};

function nodeHasSecretMeta(
  node: unknown,
  seen = new WeakSet<object>(),
): { secret: boolean; description: string; sourceEnv?: string } {
  if (!node || (typeof node !== "object" && typeof node !== "function")) {
    return { secret: false, description: "" };
  }
  const { resolved, meta } = resolveSchemaAliasWithMeta(node);
  if (
    !resolved ||
    (typeof resolved !== "object" && typeof resolved !== "function")
  ) {
    return { secret: false, description: "" };
  }
  if (seen.has(resolved as object)) {
    return { secret: false, description: "" };
  }
  seen.add(resolved as object);

  try {
    if (meta?.secret === true) {
      return {
        secret: true,
        description: meta.description,
        ...(meta.sourceEnv ? { sourceEnv: meta.sourceEnv } : {}),
      };
    }

    if (hasRuntimeSchemaAst(resolved)) {
      const branches = getSchemaBranches(resolved);
      if (branches) {
        for (const branch of branches) {
          const res = nodeHasSecretMeta(branch, seen);
          if (res.secret) return res;
        }
        return { secret: false, description: "" };
      }

      const morph = resolved as { in?: unknown; out?: unknown };
      if (morph.in && morph.in !== resolved) {
        const res = nodeHasSecretMeta(morph.in, seen);
        if (res.secret) return res;
      }
      if (
        morph.out &&
        morph.out !== resolved &&
        hasRuntimeSchemaAst(morph.out)
      ) {
        const res = nodeHasSecretMeta(morph.out, seen);
        if (res.secret) return res;
      }
      const structure = getRuntimeStructure(resolved);
      if (structure?.sequence) {
        for (const elem of structure.sequence.prefix ?? []) {
          const res = nodeHasSecretMeta(elem, seen);
          if (res.secret) return res;
        }
        if (structure.sequence.variadic) {
          const res = nodeHasSecretMeta(structure.sequence.variadic, seen);
          if (res.secret) return res;
        }
      }
      return { secret: false, description: "" };
    }

    if (Array.isArray(resolved)) {
      for (const item of resolved) {
        const res = nodeHasSecretMeta(item, seen);
        if (res.secret) return res;
      }
      return { secret: false, description: "" };
    }

    const record = resolved as SchemaNode;
    const rawMeta = record.meta;
    if (rawMeta && typeof rawMeta === "object" && rawMeta.secret === true) {
      return {
        secret: true,
        description: rawMeta.description || "",
        ...(typeof rawMeta.sourceEnv === "string" &&
        rawMeta.sourceEnv.length > 0
          ? { sourceEnv: rawMeta.sourceEnv }
          : {}),
      };
    }

    for (const [key, child] of Object.entries(record)) {
      if (
        key === "meta" ||
        key === "required" ||
        key === "optional" ||
        key === "index"
      ) {
        continue;
      }
      const res = nodeHasSecretMeta(child, seen);
      if (res.secret) return res;
    }
    return { secret: false, description: "" };
  } finally {
    seen.delete(resolved as object);
  }
}

export function getSchemaIndexSecretRules(schema: {
  json?: SchemaNode;
  configure?: () => { json: SchemaNode };
}): SchemaIndexSecretRule[] {
  const rules: SchemaIndexSecretRule[] = [];
  const ruleByKey = new Map<string, SchemaIndexSecretRule>();
  const addRule = (rule: SchemaIndexSecretRule) => {
    const key = `${rule.parentPath}\0${rule.rawPattern ?? ""}\0${rule.nestedSecretSubpaths.join("\u0001")}\0${rule.indexNesting ?? 0}`;
    const existing = ruleByKey.get(key);
    if (existing) {
      if (!rule.nestedUnderIndex && existing.nestedUnderIndex) {
        delete existing.nestedUnderIndex;
      }
      return;
    }
    ruleByKey.set(key, rule);
    rules.push(rule);
  };

  const extractSignaturePatterns = (
    signature: unknown,
  ): Array<{ rawPattern?: string; regex?: RegExp }> => {
    const out: Array<{ rawPattern?: string; regex?: RegExp }> = [];
    const seenKeys = new Set<string>();
    const addPattern = (rawPattern?: string) => {
      const dedupKey = rawPattern ?? "\0unrestricted";
      if (seenKeys.has(dedupKey)) return;
      seenKeys.add(dedupKey);
      if (rawPattern === undefined) {
        out.push({});
        return;
      }
      try {
        out.push({ rawPattern, regex: new RegExp(rawPattern) });
      } catch {
        out.push({ rawPattern });
      }
    };

    const sigRoot =
      signature &&
      (typeof signature === "object" || typeof signature === "function") &&
      (signature as { json?: unknown }).json !== undefined
        ? (signature as { json?: unknown }).json
        : signature;

    const visited = new WeakSet<object>();
    const collectSig = (node: unknown): void => {
      if (!node || typeof node !== "object") {
        addPattern(undefined);
        return;
      }
      if (visited.has(node)) return;
      visited.add(node);

      if (Array.isArray(node)) {
        for (const branch of node) {
          collectSig(branch);
        }
        return;
      }

      const obj = node as {
        branches?: unknown;
        pattern?: unknown;
      };
      if (Array.isArray(obj.branches)) {
        for (const branch of obj.branches) {
          collectSig(branch);
        }
        return;
      }

      if (Array.isArray(obj.pattern)) {
        let addedAny = false;
        for (const item of obj.pattern) {
          const ruleStr =
            typeof item === "string"
              ? item
              : item &&
                  typeof item === "object" &&
                  typeof (item as { rule?: unknown }).rule === "string"
                ? (item as { rule: string }).rule
                : undefined;
          if (ruleStr !== undefined) {
            addPattern(ruleStr);
            addedAny = true;
          }
        }
        if (addedAny) return;
      }

      addPattern(undefined);
    };

    collectSig(sigRoot);
    return out.length > 0 ? out : [{}];
  };

  const rootJson = schema.json ?? schema.configure?.().json;
  if (rootJson) {
    const seen = new WeakSet<object>();

    function collect(
      node: unknown,
      currentPath: string,
      underIndex = false,
      localIndexDepth = 0,
    ): void {
      if (!node || typeof node !== "object") return;
      if (seen.has(node)) return;
      seen.add(node);

      try {
        if (Array.isArray(node)) {
          for (const child of node) {
            collect(child, currentPath, underIndex, localIndexDepth);
          }
          return;
        }

        const schemaNode = node as SchemaNode;
        const declaredKeys = new Set<string>();
        for (const field of schemaNode.required ?? []) {
          declaredKeys.add(field.key);
        }
        for (const field of schemaNode.optional ?? []) {
          declaredKeys.add(field.key);
        }

        if (Array.isArray(schemaNode.index)) {
          for (const entry of schemaNode.index as Array<{
            signature?: unknown;
            value?: unknown;
          }>) {
            const directMeta = nodeHasSecretMeta(entry.value);
            const nestedDescriptions =
              entry.value && typeof entry.value === "object"
                ? getSchemaDescriptions({ json: entry.value as SchemaNode })
                : {};
            const nestedSecretSubpaths = Object.entries(nestedDescriptions)
              .filter(([, meta]) => meta.secret)
              .map(([subPath]) => subPath);

            if (directMeta.secret || nestedSecretSubpaths.length > 0) {
              for (const { rawPattern, regex } of extractSignaturePatterns(
                entry.signature,
              )) {
                addRule({
                  parentPath: currentPath,
                  ...(rawPattern !== undefined ? { rawPattern } : {}),
                  ...(regex ? { regex } : {}),
                  declaredKeys,
                  secret: true,
                  description: directMeta.description,
                  ...(directMeta.sourceEnv
                    ? { sourceEnv: directMeta.sourceEnv }
                    : {}),
                  nestedSecretSubpaths,
                  ...(underIndex ? { nestedUnderIndex: true } : {}),
                  ...(localIndexDepth > 0
                    ? { indexNesting: localIndexDepth }
                    : {}),
                });
              }
            }

            if (entry.value && typeof entry.value === "object") {
              collect(entry.value, currentPath, true, localIndexDepth + 1);
            }
          }
        }

        for (const field of schemaNode.required ?? []) {
          const nextPath = currentPath
            ? `${currentPath}.${field.key}`
            : field.key;
          collect(field.value, nextPath, underIndex, 0);
        }
        for (const field of schemaNode.optional ?? []) {
          const nextPath = currentPath
            ? `${currentPath}.${field.key}`
            : field.key;
          collect(field.value, nextPath, underIndex, 0);
        }
        for (const [key, child] of Object.entries(schemaNode)) {
          if (["meta", "required", "optional", "index"].includes(key)) continue;
          collect(child, currentPath, underIndex, localIndexDepth);
        }
      } finally {
        seen.delete(node);
      }
    }

    collect(rootJson, "");
  }

  if (hasRuntimeSchemaAst(schema)) {
    const active = new WeakSet<object>();

    function collectRuntime(
      node: unknown,
      currentPath: string,
      underIndex = false,
      localIndexDepth = 0,
    ): void {
      const { resolved } = resolveSchemaAliasWithMeta(node);
      if (
        !resolved ||
        (typeof resolved !== "object" && typeof resolved !== "function")
      ) {
        return;
      }
      const resolvedObj = resolved as object;
      if (active.has(resolvedObj)) return;
      active.add(resolvedObj);

      try {
        const props = getSafeProps(resolved);
        const declaredKeys = new Set<string>();
        if (props) {
          for (const prop of props) {
            if (typeof prop.key === "string") {
              declaredKeys.add(prop.key);
            }
          }
        }

        const structure = getRuntimeStructure(resolved);
        if (Array.isArray(structure?.index)) {
          for (const entry of structure.index) {
            const directMeta = nodeHasSecretMeta(entry.value);
            const nestedDescriptions =
              entry.value &&
              (typeof entry.value === "object" ||
                typeof entry.value === "function")
                ? getSchemaDescriptions(
                    entry.value as {
                      json?: SchemaNode;
                      configure?: () => { json: SchemaNode };
                    },
                  )
                : {};
            const nestedSecretSubpaths = Object.entries(nestedDescriptions)
              .filter(([, meta]) => meta.secret)
              .map(([subPath]) => subPath);

            if (directMeta.secret || nestedSecretSubpaths.length > 0) {
              for (const { rawPattern, regex } of extractSignaturePatterns(
                entry.signature,
              )) {
                addRule({
                  parentPath: currentPath,
                  ...(rawPattern !== undefined ? { rawPattern } : {}),
                  ...(regex ? { regex } : {}),
                  declaredKeys,
                  secret: true,
                  description: directMeta.description,
                  ...(directMeta.sourceEnv
                    ? { sourceEnv: directMeta.sourceEnv }
                    : {}),
                  nestedSecretSubpaths,
                  ...(underIndex ? { nestedUnderIndex: true } : {}),
                  ...(localIndexDepth > 0
                    ? { indexNesting: localIndexDepth }
                    : {}),
                });
              }
            }

            if (
              entry.value &&
              (typeof entry.value === "object" ||
                typeof entry.value === "function")
            ) {
              collectRuntime(
                entry.value,
                currentPath,
                true,
                localIndexDepth + 1,
              );
            }
          }
        }

        const branches = getSchemaBranches(resolved);
        if (branches) {
          for (const branch of branches) {
            collectRuntime(branch, currentPath, underIndex, localIndexDepth);
          }
          return;
        }

        const morph = resolved as { in?: unknown; out?: unknown };
        if (morph.in && morph.in !== resolved) {
          collectRuntime(morph.in, currentPath, underIndex, localIndexDepth);
        }
        if (
          morph.out &&
          morph.out !== resolved &&
          hasRuntimeSchemaAst(morph.out)
        ) {
          collectRuntime(morph.out, currentPath, underIndex, localIndexDepth);
        }

        if (structure?.sequence) {
          for (const elem of structure.sequence.prefix ?? []) {
            collectRuntime(elem, currentPath, underIndex, localIndexDepth);
          }
          if (structure.sequence.variadic) {
            collectRuntime(
              structure.sequence.variadic,
              currentPath,
              underIndex,
              localIndexDepth,
            );
          }
        }

        if (props) {
          for (const prop of props) {
            if (typeof prop.key !== "string" || UNSAFE_KEYS.has(prop.key)) {
              continue;
            }
            const nextPath = currentPath
              ? `${currentPath}.${prop.key}`
              : prop.key;
            collectRuntime(prop.value, nextPath, underIndex, 0);
          }
        }
      } finally {
        active.delete(resolvedObj);
      }
    }

    collectRuntime(schema, "");
  }

  return rules;
}

export type ResolvedSchemaSecrets = {
  descriptions: Record<
    string,
    { description: string; secret: boolean; sourceEnv?: string }
  >;
  indexRules: SchemaIndexSecretRule[];
  secretPaths: Array<{ path: string; segments: string[] }>;
};

function collectValuesAtSegments(
  current: unknown,
  segments: readonly string[],
  idx: number,
  out: unknown[],
  seen = new Set<object>(),
): void {
  if (Array.isArray(current)) {
    if (seen.has(current)) return;
    seen.add(current);
    try {
      for (const item of current) {
        collectValuesAtSegments(item, segments, idx, out, seen);
      }
    } finally {
      seen.delete(current);
    }
    return;
  }
  if (idx >= segments.length) {
    out.push(current);
    return;
  }
  if (!current || typeof current !== "object" || current instanceof Date) {
    return;
  }
  if (seen.has(current)) return;
  const record = current as Record<string, unknown>;
  const seg = segments[idx];
  if (!Object.hasOwn(record, seg)) return;
  seen.add(current);
  try {
    collectValuesAtSegments(record[seg], segments, idx + 1, out, seen);
  } finally {
    seen.delete(current);
  }
}

function collectRuntimeSchemaSecrets(
  schemaNode: unknown,
  envValue: unknown,
  currentSegments: readonly string[],
  descriptions: Record<
    string,
    { description: string; secret: boolean; sourceEnv?: string }
  >,
  secretPaths: Array<{ path: string; segments: string[] }>,
  seenSecretPaths: Set<string>,
  pairSeen = new WeakMap<object, WeakSet<object>>(),
): void {
  const resolved = resolveSchemaAlias(schemaNode);
  if (
    !resolved ||
    (typeof resolved !== "object" && typeof resolved !== "function")
  ) {
    return;
  }

  let seenForSchema: WeakSet<object> | undefined;
  const schemaObj = resolved as object;
  if (envValue && typeof envValue === "object") {
    seenForSchema = pairSeen.get(schemaObj);
    if (!seenForSchema) {
      seenForSchema = new WeakSet<object>();
      pairSeen.set(schemaObj, seenForSchema);
    }
    if (seenForSchema.has(envValue as object)) return;
    seenForSchema.add(envValue as object);
  }

  try {
    const meta = getSchemaNodeMeta(resolved);
    const dotPath = currentSegments.join(".");
    if (meta && dotPath) {
      const previous = Object.hasOwn(descriptions, dotPath)
        ? descriptions[dotPath]
        : undefined;
      const isSecret = previous?.secret === true || meta.secret === true;
      const description = meta.description || previous?.description || "";
      const sourceEnv =
        (typeof meta.sourceEnv === "string" && meta.sourceEnv.length > 0
          ? meta.sourceEnv
          : undefined) ?? previous?.sourceEnv;
      descriptions[dotPath] = {
        description,
        secret: isSecret,
        ...(sourceEnv ? { sourceEnv } : {}),
      };
      if (isSecret && !seenSecretPaths.has(dotPath)) {
        seenSecretPaths.add(dotPath);
        secretPaths.push({ path: dotPath, segments: [...currentSegments] });
      }
    }

    const branches = getSchemaBranches(resolved);
    if (branches) {
      const matched = selectMatchingBranch(branches, envValue);
      if (matched) {
        collectRuntimeSchemaSecrets(
          matched,
          envValue,
          currentSegments,
          descriptions,
          secretPaths,
          seenSecretPaths,
          pairSeen,
        );
      }
      return;
    }

    const morph = resolved as { in?: unknown; out?: unknown };
    if (morph.in && morph.in !== resolved) {
      collectRuntimeSchemaSecrets(
        morph.in,
        envValue,
        currentSegments,
        descriptions,
        secretPaths,
        seenSecretPaths,
        pairSeen,
      );
    }
    if (morph.out && morph.out !== resolved && hasRuntimeSchemaAst(morph.out)) {
      collectRuntimeSchemaSecrets(
        morph.out,
        envValue,
        currentSegments,
        descriptions,
        secretPaths,
        seenSecretPaths,
        pairSeen,
      );
    }

    if (Array.isArray(envValue)) {
      const seq = (
        resolved as {
          internal?: {
            structure?: {
              sequence?: {
                prefix?: readonly unknown[];
                variadic?: unknown;
              };
            };
          };
        }
      ).internal?.structure?.sequence;
      if (!seq) return;
      for (let i = 0; i < envValue.length; i++) {
        const elemSchema = seq.prefix?.[i] ?? seq.variadic;
        if (!elemSchema) continue;
        collectRuntimeSchemaSecrets(
          elemSchema,
          envValue[i],
          currentSegments,
          descriptions,
          secretPaths,
          seenSecretPaths,
          pairSeen,
        );
      }
      return;
    }

    if (!envValue || typeof envValue !== "object" || envValue instanceof Date) {
      return;
    }

    const record = envValue as Record<string, unknown>;
    const props = getSafeProps(resolved);
    const declaredKeys = new Set<string>();
    if (props) {
      for (const prop of props) {
        const propKey = String(prop.key);
        declaredKeys.add(propKey);
        if (UNSAFE_KEYS.has(propKey)) continue;
        if (!Object.hasOwn(record, propKey)) continue;
        const childVal = record[propKey];
        if (childVal === undefined) continue;
        collectRuntimeSchemaSecrets(
          prop.value,
          childVal,
          [...currentSegments, propKey],
          descriptions,
          secretPaths,
          seenSecretPaths,
          pairSeen,
        );
      }
    }

    const indexEntries = (
      resolved as {
        internal?: {
          structure?: {
            index?: ReadonlyArray<{
              signature?: { allows?: (k: string) => boolean };
              value?: unknown;
            }>;
          };
        };
      }
    ).internal?.structure?.index;
    if (Array.isArray(indexEntries)) {
      for (const [entryKey, entryVal] of Object.entries(record)) {
        if (
          entryKey === "$schema" ||
          declaredKeys.has(entryKey) ||
          UNSAFE_KEYS.has(entryKey)
        ) {
          continue;
        }
        const matchedIndex = indexEntries.find((entry) =>
          typeof entry.signature?.allows === "function"
            ? entry.signature.allows(entryKey)
            : true,
        );
        if (!matchedIndex?.value) continue;
        collectRuntimeSchemaSecrets(
          matchedIndex.value,
          entryVal,
          [...currentSegments, entryKey],
          descriptions,
          secretPaths,
          seenSecretPaths,
          pairSeen,
        );
      }
    }
  } finally {
    seenForSchema?.delete(envValue as object);
  }
}

export function resolveSchemaSecretMetadata(
  schema: {
    json?: SchemaNode;
    configure?: () => { json: SchemaNode };
  },
  envObj: unknown,
): ResolvedSchemaSecrets {
  const descriptions = getSchemaDescriptions(schema);
  const indexRules = getSchemaIndexSecretRules(schema);
  const secretPaths = Object.entries(descriptions)
    .filter(([, metadata]) => metadata.secret)
    .map(([secretPath]) => ({
      path: secretPath,
      segments: secretPath.split("."),
    }));
  const seenSecretPaths = new Set(secretPaths.map((entry) => entry.path));

  collectRuntimeSchemaSecrets(
    schema,
    envObj,
    [],
    descriptions,
    secretPaths,
    seenSecretPaths,
  );

  for (const rule of indexRules) {
    if (rule.nestedUnderIndex) continue;
    const parentSegments = rule.parentPath ? rule.parentPath.split(".") : [];
    const matchedParents: unknown[] = [];
    if (parentSegments.length === 0) {
      matchedParents.push(envObj);
    } else {
      collectValuesAtSegments(envObj, parentSegments, 0, matchedParents);
    }
    if (matchedParents.length === 0) continue;

    const visitValue = (val: unknown, seen = new WeakSet<object>()): void => {
      if (!val || typeof val !== "object" || val instanceof Date) {
        return;
      }
      if (seen.has(val)) return;
      seen.add(val);
      if (Array.isArray(val)) {
        for (const item of val) visitValue(item, seen);
        return;
      }
      for (const key of Object.keys(val)) {
        if (key === "$schema" || rule.declaredKeys.has(key)) continue;
        if (
          rule.rawPattern !== undefined &&
          rule.regex &&
          !rule.regex.test(key)
        ) {
          continue;
        }

        const baseSegments = [...parentSegments, key];
        const basePath = baseSegments.join(".");
        if (rule.nestedSecretSubpaths.length === 0) {
          if (!seenSecretPaths.has(basePath)) {
            seenSecretPaths.add(basePath);
            secretPaths.push({ path: basePath, segments: baseSegments });
          }
          if (!Object.hasOwn(descriptions, basePath)) {
            descriptions[basePath] = {
              description: rule.description,
              secret: true,
              ...(rule.sourceEnv ? { sourceEnv: rule.sourceEnv } : {}),
            };
          }
        } else {
          for (const subPath of rule.nestedSecretSubpaths) {
            const fullSegments = [...baseSegments, ...subPath.split(".")];
            const fullPath = fullSegments.join(".");
            if (!seenSecretPaths.has(fullPath)) {
              seenSecretPaths.add(fullPath);
              secretPaths.push({ path: fullPath, segments: fullSegments });
            }
            if (!Object.hasOwn(descriptions, fullPath)) {
              descriptions[fullPath] = {
                description: rule.description,
                secret: true,
                ...(rule.sourceEnv ? { sourceEnv: rule.sourceEnv } : {}),
              };
            }
          }
        }
      }
    };

    for (const parentValue of matchedParents) {
      visitValue(parentValue);
    }
  }

  return { descriptions, indexRules, secretPaths };
}
