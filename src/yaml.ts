type YamlMeta = {
  description: string;
};

function quoteYamlString(value: string): string {
  const jsonString = JSON.stringify(value);
  return Array.from(jsonString, (character) => {
    const code = character.charCodeAt(0);
    const needsEscape =
      (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
    return needsEscape ? `\\u${code.toString(16).padStart(4, "0")}` : character;
  }).join("");
}

/**
 * Converts a scalar value to a YAML string.
 * @param value - The value to convert
 * @returns The YAML string representation or null for non-scalar collections
 */
export function yamlScalarToString(value: unknown): string | null {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return quoteYamlString(value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) return ".nan";
    if (value === Number.POSITIVE_INFINITY) return ".inf";
    if (value === Number.NEGATIVE_INFINITY) return "-.inf";
    if (Object.is(value, -0)) return "-0.0";
    return String(value);
  }
  if (typeof value === "boolean") return String(value);
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error("Unsupported YAML value: invalid Date");
    }
    return quoteYamlString(value.toISOString());
  }
  if (Array.isArray(value) && value.length === 0) return "[]";
  if (typeof value === "object" && Object.keys(value).length === 0) return "{}";
  return null;
}

function quoteYamlKey(key: string): string {
  const isPlainKey = /^[A-Za-z_][A-Za-z0-9_-]*$/.test(key);
  const isImplicitValue =
    /^(?:null|true|false|yes|no|on|off|y|n|\.nan|[-+]?\.inf)$/i.test(key);
  return isPlainKey && !isImplicitValue ? key : quoteYamlString(key);
}

function escapeCommentControlCharacters(value: string): string {
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    const isDisallowedControl =
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      (code >= 0x7f && code <= 0x9f);
    return isDisallowedControl
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : character;
  }).join("");
}

function formatYamlComment(
  description: string,
  currentIndent: string,
): string[] {
  return description
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map((line) => `${currentIndent}# ${escapeCommentControlCharacters(line)}`);
}

function convertYamlArray(
  array: unknown[],
  currentIndent: string,
  indent: string,
  descriptions?: Record<string, YamlMeta>,
  parentPath = "",
  seen: Set<object> = new Set(),
): string[] {
  if (seen.has(array)) {
    throw new Error("circular reference in YAML value");
  }
  seen.add(array);
  try {
    const lines: string[] = [];
    const childIndent = currentIndent + indent;

    for (const item of array) {
      const scalar = yamlScalarToString(item);
      if (scalar !== null) {
        lines.push(`${currentIndent}- ${scalar}`);
        continue;
      }

      const itemLines = convertYamlValue(
        item,
        childIndent,
        indent,
        descriptions,
        parentPath,
        seen,
      );
      lines.push(
        `${currentIndent}- ${itemLines[0].substring(childIndent.length)}`,
      );
      lines.push(...itemLines.slice(1));
    }

    return lines;
  } finally {
    seen.delete(array);
  }
}

function convertYamlObject(
  obj: object,
  currentIndent: string,
  indent: string,
  descriptions?: Record<string, YamlMeta>,
  parentPath = "",
  seen: Set<object> = new Set(),
): string[] {
  if (seen.has(obj)) {
    throw new Error("circular reference in YAML value");
  }
  seen.add(obj);
  try {
    const lines: string[] = [];
    const childIndent = currentIndent + indent;

    for (const [key, value] of Object.entries(obj)) {
      const fullPath = parentPath ? `${parentPath}.${key}` : key;
      const { description } = descriptions?.[fullPath] ?? {};
      if (description) {
        lines.push(...formatYamlComment(description, currentIndent));
      }

      const scalar = yamlScalarToString(value);
      if (scalar !== null) {
        lines.push(`${currentIndent}${quoteYamlKey(key)}: ${scalar}`);
        continue;
      }

      lines.push(`${currentIndent}${quoteYamlKey(key)}:`);
      lines.push(
        ...convertYamlValue(
          value,
          childIndent,
          indent,
          descriptions,
          fullPath,
          seen,
        ),
      );
    }

    return lines;
  } finally {
    seen.delete(obj);
  }
}

function convertYamlValue(
  value: unknown,
  currentIndent: string,
  indent: string,
  descriptions?: Record<string, YamlMeta>,
  parentPath = "",
  seen: Set<object> = new Set(),
): string[] {
  const scalar = yamlScalarToString(value);
  if (scalar !== null) return [currentIndent + scalar];

  if (Array.isArray(value)) {
    return convertYamlArray(
      value,
      currentIndent,
      indent,
      descriptions,
      parentPath,
      seen,
    );
  }

  if (typeof value === "object" && value !== null) {
    return convertYamlObject(
      value,
      currentIndent,
      indent,
      descriptions,
      parentPath,
      seen,
    );
  }

  throw new Error(`Unsupported YAML value: ${typeof value} is not supported`);
}

/**
 * Serializes an object to YAML.
 * @param obj - The object to serialize
 * @param currentIndent - The current indentation string
 * @returns The serialized YAML string
 */
export function serializeYamlObject(
  obj: unknown,
  currentIndent = "",
  descriptions?: Record<string, YamlMeta>,
): string {
  return convertYamlValue(obj, currentIndent, "  ", descriptions).join("\n");
}
