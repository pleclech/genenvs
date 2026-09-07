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

function serializeEnvValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "string") {
    return quoteEnvString(value);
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
    return quoteEnvString(jsonStr);
  }
  return "null";
}

function flattenObject(
  obj: Record<string, unknown>,
  parentKey = "",
  result: Record<string, unknown> = {},
): Record<string, unknown> {
  for (const [key, value] of Object.entries(obj)) {
    const newKey = parentKey ? `${parentKey}_${key}` : key;

    if (value && typeof value === "object" && !Array.isArray(value)) {
      const entries = Object.entries(value);
      if (entries.length === 0) {
        result[newKey] = value;
      } else {
        flattenObject(value as Record<string, unknown>, newKey, result);
      }
    } else {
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
  const obj = Object.fromEntries(entries);
  const flattened = flattenObject(obj);
  const lines: string[] = [];
  const descriptions = options.descriptions;

  for (const [key, value] of Object.entries(flattened)) {
    const prefix = options.prefix ? `${options.prefix}_` : "";
    let comment = "";
    if (!options.noComments) {
      const path = key.split("_").join(".");
      const { description } = descriptions?.[path] ?? {};
      comment = description ? `${formatEnvComment(description)}\n` : "";
    }
    lines.push(
      `${comment}${prefix}${key.toUpperCase()}=${serializeEnvValue(value)}`,
    );
  }

  return lines.join("\n");
}
