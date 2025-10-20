type YamlMeta = {
  description: string;
};

/**
 * Converts a scalar value to a YAML string
 * @param value - The value to convert
 * @returns The YAML string representation or null if not a scalar
 */
export function yamlScalarToString(value: unknown): string | null {
  if (value === null || value === undefined) return "null";
  const typeOfValue = typeof value;
  if (typeOfValue === "string") return `"${value}"`;
  if (typeOfValue === "number" || typeOfValue === "boolean")
    return String(value);
  if (value instanceof Date) return `"${value.toISOString()}"`;
  if (Array.isArray(value) && value.length === 0) return "[]";
  if (typeOfValue === "object" && Object.keys(value).length === 0) return "{}";
  return null;
}

function isNotScalar(value: unknown): boolean {
  return value !== null && typeof value === "object";
}

function quoteYamlKey(key: string): string {
  if (key.match(/^[a-zA-Z_][a-zA-Z0-9_]*$/)) {
    return key;
  }
  return `"${key}"`;
}

function convertYamlArray(
  array: unknown[],
  currentIndent: string,
  indent: string,
  descriptions?: Record<string, YamlMeta>,
  parentPath = "",
): string[] {
  const lines: string[] = [];
  const childIndent = currentIndent + indent;
  for (const item of array) {
    const itemLines = convertYamlValue(
      item,
      childIndent,
      indent,
      descriptions,
      parentPath,
    );
    const firstLine = `${currentIndent}- ${itemLines[0].substring(childIndent.length)}`;
    lines.push(firstLine);
    lines.push(...itemLines.slice(1));
  }
  return lines;
}

function convertYamlObject(
  obj: object,
  currentIndent: string,
  indent: string,
  descriptions?: Record<string, YamlMeta>,
  parentPath = "",
): string[] {
  const lines: string[] = [];
  const childIndent = currentIndent + indent;
  const entries = Object.entries(obj);
  for (const [key, value] of entries) {
    const fullPath = parentPath ? `${parentPath}.${key}` : key;
    const { description } = descriptions?.[fullPath] ?? {};
    if (description) {
      lines.push(`${currentIndent}# ${description}`);
    }

    const valueLines = convertYamlValue(
      value,
      childIndent,
      indent,
      descriptions,
      fullPath,
    );
    if (isNotScalar(value)) {
      lines.push(`${currentIndent}${quoteYamlKey(key)}:`);
      lines.push(...valueLines);
      continue;
    }
    const firstValueLine = valueLines[0].substring(childIndent.length);
    lines.push(`${currentIndent}${quoteYamlKey(key)}: ${firstValueLine}`);
    lines.push(...valueLines.slice(1));
  }
  return lines;
}

function convertYamlValue(
  value: unknown,
  currentIndent: string,
  indent: string,
  descriptions?: Record<string, YamlMeta>,
  parentPath = "",
): string[] {
  const scalar = yamlScalarToString(value);
  if (scalar !== null) {
    return [currentIndent + scalar];
  }

  if (Array.isArray(value)) {
    return convertYamlArray(
      value,
      currentIndent,
      indent,
      descriptions,
      parentPath,
    );
  }

  if (typeof value === "object") {
    return convertYamlObject(
      // biome-ignore lint/style/noNonNullAssertion: value is not null
      value!,
      currentIndent,
      indent,
      descriptions,
      parentPath,
    );
  }

  return [`${currentIndent}null`];
}

/**
 * Serializes an object to a YAML string
 * @param obj - The object to serialize
 * @param currentIndent - The current indentation string
 * @returns The serialized YAML string
 */
export function serializeYamlObject(
  obj: unknown,
  currentIndent = "",
  descriptions?: Record<string, YamlMeta>,
): string {
  const lines = convertYamlValue(obj, currentIndent, "  ", descriptions);
  return lines.join("\n");
}
