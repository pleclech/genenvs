type EnvMeta = {
  description: string;
};

interface SerializeOptions {
  indent?: string;
  format?: string;
  prefix?: string;
  descriptions?: Record<string, EnvMeta>;
  noComments?: boolean;
}

function quoteEnvString(value: string): string {
  const escapedExpansion = value.replace(/\$/g, "\\$");

  if (!value.includes('"') && !value.includes("\\")) {
    return `"${escapedExpansion.replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;
  }
  if (!value.includes("'")) return `'${escapedExpansion}'`;
  if (!value.includes("`")) return `\`${escapedExpansion}\``;

  const canRemainUnquoted =
    !value.includes("#") &&
    !value.includes("\n") &&
    !value.includes("\r") &&
    value.trim() === value;
  if (canRemainUnquoted) return escapedExpansion;

  throw new Error(
    "Unsupported ENV string: Bun cannot round-trip a value containing every quote delimiter together with comments, line breaks, or surrounding whitespace",
  );
}

/** Converts a supported ENV value to the raw string passed to child processes. */
export function envValueToString(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value.toString();
  }
  if (Array.isArray(value) || (typeof value === "object" && value !== null)) {
    // For arrays and objects, use JSON encoding
    const jsonStr = JSON.stringify(value);
    if (jsonStr === undefined) {
      throw new Error(`Unsupported ENV value: ${typeof value}`);
    }
    return jsonStr;
  }
  throw new Error(`Unsupported ENV value: ${typeof value} is not supported`);
}

function serializeEnvValue(value: unknown): string {
  const stringValue = envValueToString(value);
  return typeof value === "string" ||
    (typeof value === "object" && value !== null)
    ? quoteEnvString(stringValue)
    : stringValue;
}

function flattenObject(
  obj: Record<string, unknown>,
  parentKey = "",
  result: Record<string, unknown> = Object.create(null),
  seen: Set<object> = new Set(),
): Record<string, unknown> {
  for (const [key, value] of Object.entries(obj)) {
    const newKey = parentKey ? `${parentKey}_${key}` : key;

    if (value && typeof value === "object" && !Array.isArray(value)) {
      if (seen.has(value)) {
        throw new Error(`circular reference in ENV value at <${newKey}>`);
      }
      const entries = Object.entries(value);
      if (entries.length === 0) {
        if (Object.hasOwn(result, newKey)) {
          throw new Error(`duplicate ENV key <${newKey.toUpperCase()}>`);
        }
        result[newKey] = value;
      } else {
        seen.add(value);
        try {
          flattenObject(value as Record<string, unknown>, newKey, result, seen);
        } finally {
          seen.delete(value);
        }
      }
    } else {
      if (Object.hasOwn(result, newKey)) {
        throw new Error(`duplicate ENV key <${newKey.toUpperCase()}>`);
      }
      result[newKey] = value;
    }
  }

  return result;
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

function formatEnvComment(description: string): string {
  return description
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map((line) => `# ${escapeCommentControlCharacters(line)}`)
    .join("\n");
}

/**
 * Serializes an object to environment variables format
 * @param entries - Array of key-value pairs to serialize
 * @param options - Serialization options
 * @returns The serialized environment variables string
 */
export function serializeEnvObject(
  entries: [string, unknown][],
  options: SerializeOptions,
): string {
  const obj = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of entries) {
    if (Object.hasOwn(obj, key)) {
      throw new Error(`duplicate ENV key <${key.toUpperCase()}>`);
    }
    obj[key] = value;
  }
  const flattened = flattenObject(obj);
  const lines: string[] = [];
  const descriptions = options.descriptions;
  const emittedKeys = new Set<string>();

  for (const [key, value] of Object.entries(flattened)) {
    const prefix = options.prefix ? `${options.prefix}_` : "";
    let comment = "";
    if (!options.noComments) {
      const path = key.split("_").join(".");
      const { description } = descriptions?.[path] ?? {};
      comment = description ? `${formatEnvComment(description)}\n` : "";
    }
    const emittedKey = `${prefix}${key.toUpperCase()}`;
    if (emittedKeys.has(emittedKey)) {
      throw new Error(`duplicate ENV key <${emittedKey}>`);
    }
    emittedKeys.add(emittedKey);
    lines.push(`${comment}${emittedKey}=${serializeEnvValue(value)}`);
  }

  return lines.join("\n");
}
