const INDENT = "  ";

type JsMeta = {
  description: string;
};

interface SerializeOptions {
  indent?: string;
  descriptions?: Record<string, JsMeta>;
}

/**
 * Converts a value to its JavaScript string representation without formatting
 */
function valueToString(
  value: unknown,
  indent = INDENT,
  level = 0,
  descriptions?: Record<string, JsMeta>,
  parentPath = "",
  seen: Set<object> = new Set(),
): string {
  if (value == null) return "null";

  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "number":
      return Object.is(value, -0) ? "-0" : value.toString();
    case "boolean":
      return value.toString();
    case "object":
      if (value instanceof Date) {
        if (Number.isNaN(value.getTime())) {
          throw new Error("Unsupported JS value: invalid Date");
        }
        return JSON.stringify(value.toISOString());
      }
      if (seen.has(value)) {
        throw new Error("circular reference in JS value");
      }
      if (Array.isArray(value)) {
        if (value.length === 0) return "[]";
        seen.add(value);
        try {
          return `[${value
            .map((item) =>
              valueToString(
                item,
                indent,
                level,
                descriptions,
                parentPath,
                seen,
              ),
            )
            .join(", ")}]`;
        } finally {
          seen.delete(value);
        }
      }
      seen.add(value);
      try {
        return formatObject(
          value as Record<string, unknown>,
          indent,
          level,
          descriptions,
          parentPath,
          seen,
        );
      } finally {
        seen.delete(value);
      }
    default:
      throw new Error(`Unsupported JS value: ${typeof value} is not supported`);
  }
}

function formatKey(key: string): string {
  if (key === "__proto__") return '["__proto__"]';
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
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

function formatComment(description: string, indent: string): string {
  return `${description
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map((line) => `${indent}// ${escapeCommentControlCharacters(line)}`)
    .join("\n")}\n`;
}

/**
 * Formats an object with proper indentation
 */
function formatObject(
  obj: Record<string, unknown>,
  indent = INDENT,
  level = 0,
  descriptions?: Record<string, JsMeta>,
  parentPath = "", // Add parent path tracking
  seen: Set<object> = new Set(),
): string {
  const entries = Object.entries(obj);
  if (entries.length === 0) return "{}";

  const baseIndent = indent.repeat(level);
  const childIndent = indent.repeat(level + 1);

  const items = entries.map(([key, value]) => {
    const fullPath = parentPath ? `${parentPath}.${key}` : key;
    const { description } = descriptions?.[fullPath] ?? {};
    const comment = description ? formatComment(description, childIndent) : "";
    const valueStr = valueToString(
      value,
      indent,
      level + 1,
      descriptions,
      fullPath,
      seen,
    );
    return `${comment}${childIndent}${formatKey(key)}: ${valueStr}`;
  });

  return `{\n${items.join(",\n")}\n${baseIndent}}`;
}

/**
 * Serializes a JavaScript value to a string
 * @param value - The value to serialize
 * @param indent - Current indentation level (unused in new implementation)
 * @param isRoot - Whether this is the root level object (unused in new implementation)
 * @returns The serialized JavaScript string
 */
export function serializeJsValue(value: unknown, indent = ""): string {
  return valueToString(value, indent || INDENT);
}

/**
 * Serializes an object to a JavaScript module exports statement
 * @param entries - Array of key-value pairs to serialize
 * @param options - Serialization options
 * @returns The serialized JavaScript string
 */
export function serializeJsObject(
  format: "JS" | "TS",
  entries: [string, unknown][],
  options?: SerializeOptions,
): string {
  const obj = Object.create(null) as Record<string, unknown>;
  for (const [key, value] of entries) {
    obj[key] = value;
  }
  const eol = format === "TS" ? " as const" : "";
  return `export default ${formatObject(
    obj,
    options?.indent || INDENT,
    0,
    options?.descriptions,
  )}${eol};`;
}
