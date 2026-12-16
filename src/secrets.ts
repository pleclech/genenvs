import { type } from "arktype";
import "./types";

const MISSING_SECRET_PREFIX = "\0__GENENVS_MISSING_SECRET__:";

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
      if (val.trim() === "") {
        throw new Error(
          `invalid numeric environment variable <${name}>: expected finite number, received <${val}>`,
        );
      }
      const numberValue = Number(val);
      if (!Number.isFinite(numberValue)) {
        throw new Error(
          `invalid numeric environment variable <${name}>: expected finite number, received <${val}>`,
        );
      }
      return numberValue;
    }
    case "boolean":
      switch (val.trim().toLowerCase()) {
        case "true":
        case "1":
          return true;
        case "false":
        case "0":
          return false;
        default:
          throw new Error(
            `invalid boolean environment variable <${name}>: expected true, false, 1, or 0, received <${val}>`,
          );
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

export function isMissingSecret(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(MISSING_SECRET_PREFIX);
}

export function getMissingSecretEnvName(marker: unknown): string | undefined {
  if (!isMissingSecret(marker)) return undefined;
  const name = marker.slice(MISSING_SECRET_PREFIX.length);
  return name.length > 0 ? name : undefined;
}

export function hasMissingSecret(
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

export function assertNoMissingSecrets(
  value: unknown,
  currentPath: readonly string[],
  seen: Set<object> = new Set(),
): void {
  if (isMissingSecret(value)) {
    const envName = getMissingSecretEnvName(value) ?? "";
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

const SECRET_OVERRIDES_SYMBOL = Symbol.for("@atoc/genenvs/secretOverrides");

function getSecretOverridesStore(): ReadonlyMap<string, string> | null {
  const store = (globalThis as Record<symbol, unknown>)[
    SECRET_OVERRIDES_SYMBOL
  ];
  return store instanceof Map ? store : null;
}

export function setSecretOverrides(
  overrides: ReadonlyMap<string, string> | null,
): void {
  const globalStore = globalThis as Record<symbol, unknown>;
  if (overrides === null) {
    delete globalStore[SECRET_OVERRIDES_SYMBOL];
    return;
  }
  globalStore[SECRET_OVERRIDES_SYMBOL] = overrides;
}

export function getSecretValue(name: string): string | undefined {
  const secretOverrides = getSecretOverridesStore();
  if (secretOverrides?.has(name)) {
    return secretOverrides.get(name);
  }
  return process.env[name];
}

/**
 * Creates a lazy required secret environment variable getter.
 * Resolves to process.env[name] (or in-memory secret overrides) when non-empty;
 * otherwise emits an internal marker that is redacted in preview/diff/check/manifest
 * and fails closed when plaintext secret rendering is requested.
 */
export function secretEnvVar(name: string): () => string {
  if (name.trim().length === 0) {
    throw new Error("secret environment variable name must be non-empty");
  }
  return () => {
    const val = getSecretValue(name);
    return val !== undefined && val !== ""
      ? val
      : `${MISSING_SECRET_PREFIX}${name}`;
  };
}

/**
 * Defines a required secret string schema field backed by process.env[name].
 */
export function secretEnv(name: string, description?: string) {
  return type("string")
    .configure({
      secret: true,
      sourceEnv: name,
      ...(description ? { description } : {}),
    })
    .default(secretEnvVar(name));
}

export function pathStartsWith(
  pathSegments: readonly string[],
  prefix: readonly string[],
): boolean {
  return (
    prefix.length <= pathSegments.length &&
    prefix.every((segment, index) => pathSegments[index] === segment)
  );
}

export function redactSecretValue(
  value: unknown,
  currentPath: readonly string[],
  secretPaths: readonly { segments: readonly string[] }[],
  active: WeakSet<object> = new WeakSet(),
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
  if (active.has(value)) {
    const loc = currentPath.join(".") || "<root>";
    throw new Error(`circular reference in secret value at <${loc}>`);
  }
  active.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) =>
        redactSecretValue(item, currentPath, descendantSecrets, active),
      );
    }

    const redacted = Object.create(null) as Record<string, unknown>;
    for (const [key, childValue] of Object.entries(value)) {
      redacted[key] = redactSecretValue(
        childValue,
        [...currentPath, key],
        descendantSecrets,
        active,
      );
    }
    return redacted;
  } finally {
    active.delete(value);
  }
}
