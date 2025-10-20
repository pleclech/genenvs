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

function serializeEnvValue(value: unknown): string {
  if (value === null || value === undefined) {
    return "null";
  }
  if (typeof value === "string") {
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value.toString();
  }
  if (Array.isArray(value) || (typeof value === "object" && value !== null)) {
    // For arrays and objects, use JSON encoding
    const jsonStr = JSON.stringify(value);
    // Escape quotes since we're wrapping in double quotes
    return `"${jsonStr.replace(/"/g, '\\"')}"`;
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
      flattenObject(value as Record<string, unknown>, newKey, result);
    } else {
      result[newKey] = value;
    }
  }

  return result;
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
      comment = description ? `# ${description}\n` : "";
    }
    lines.push(
      `${comment}${prefix}${key.toUpperCase()}=${serializeEnvValue(value)}`,
    );
  }

  return lines.join("\n");
}
