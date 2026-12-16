// TOML serialization types
export type TomlValue =
  | string
  | number
  | boolean
  | Date
  | TomlArray
  | TomlObject;
export type TomlArray = TomlValue[];
export type TomlObject = { [key: string]: TomlValue };

type TomlMeta = {
  description: string;
};

type TomlSection = {
  path: string[];
  lines: string[];
};

function quoteTomlString(value: string): string {
  return JSON.stringify(value)
    .replace(/\\./g, (seq) => (seq === "\\t" ? "\\u0009" : seq))
    .replace(/\u007f/g, "\\u007F");
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : quoteTomlString(key);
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

function formatTomlComment(description: string): string {
  return description
    .split(/\r\n|[\n\r\u2028\u2029]/)
    .map((line) => `# ${escapeCommentControlCharacters(line)}`)
    .join("\n");
}

function unsupportedTomlValue(path: string[], value: unknown): never {
  const valueType = value === null ? "null" : typeof value;
  const keyPath = path.length > 0 ? path.join(".") : "<root>";
  throw new Error(
    `Unsupported TOML value at ${keyPath}: ${valueType} is not supported`,
  );
}

function serializeTomlNumber(value: number): string {
  if (Number.isNaN(value)) return "nan";
  if (value === Number.POSITIVE_INFINITY) return "inf";
  if (value === Number.NEGATIVE_INFINITY) return "-inf";
  if (Object.is(value, -0)) return "-0.0";
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
    return value.toExponential();
  }
  return String(value);
}

function serializeTomlValue(
  value: unknown,
  path: string[],
  seen: Set<object> = new Set(),
): string {
  if (value === null || value === undefined) {
    return unsupportedTomlValue(path, value);
  }
  if (typeof value === "string") return quoteTomlString(value);
  if (typeof value === "number") return serializeTomlNumber(value);
  if (typeof value === "boolean") return String(value);
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error(
        `Unsupported TOML value at ${path.join(".")}: invalid Date`,
      );
    }
    return quoteTomlString(value.toISOString());
  }
  if (Array.isArray(value)) return serializeTomlArray(value, path, seen);
  if (typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return unsupportedTomlValue(path, value);
    }
    return serializeTomlInlineObject(
      value as Record<string, unknown>,
      path,
      seen,
    );
  }
  return unsupportedTomlValue(path, value);
}

function serializeTomlArray(
  array: unknown[],
  path: string[],
  seen: Set<object> = new Set(),
): string {
  if (seen.has(array)) {
    throw new Error("circular reference in TOML value");
  }
  seen.add(array);
  try {
    return `[${array
      .map((value, index) =>
        serializeTomlValue(value, [...path, String(index)], seen),
      )
      .join(", ")}]`;
  } finally {
    seen.delete(array);
  }
}

function serializeTomlInlineObject(
  obj: Record<string, unknown>,
  path: string[],
  seen: Set<object> = new Set(),
): string {
  if (seen.has(obj)) {
    throw new Error("circular reference in TOML value");
  }
  seen.add(obj);
  try {
    const entries = Object.entries(obj)
      .map(
        ([key, value]) =>
          `${formatTomlKey(key)} = ${serializeTomlValue(value, [...path, key], seen)}`,
      )
      .join(", ");
    return `{ ${entries} }`;
  } finally {
    seen.delete(obj);
  }
}

function isTomlTable(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  if (Array.isArray(value) || value instanceof Date) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function buildTomlStructure(
  obj: Record<string, unknown>,
  descriptions?: Record<string, TomlMeta>,
): Map<string, TomlSection> {
  const sections = new Map<string, TomlSection>();
  const seen = new Set<object>();

  function getSection(path: string[]): TomlSection {
    const sectionKey = path.map(formatTomlKey).join(".");
    let section = sections.get(sectionKey);
    if (!section) {
      section = { path, lines: [] };
      sections.set(sectionKey, section);
    }
    return section;
  }

  function addTable(table: Record<string, unknown>, path: string[]) {
    if (seen.has(table)) {
      throw new Error("circular reference in TOML value");
    }
    seen.add(table);
    try {
      const section = getSection(path);

      for (const [key, value] of Object.entries(table)) {
        const valuePath = [...path, key];
        if (isTomlTable(value)) {
          addTable(value, valuePath);
          continue;
        }

        const { description } = descriptions?.[valuePath.join(".")] ?? {};
        const comment = description
          ? `${formatTomlComment(description)}\n`
          : "";
        section.lines.push(
          `${comment}${formatTomlKey(key)} = ${serializeTomlValue(
            value,
            valuePath,
            seen,
          )}`,
        );
      }
    } finally {
      seen.delete(table);
    }
  }

  addTable(obj, []);
  return sections;
}

/**
 * Serializes an object to a string accepted by TOML 1.0 readers.
 * @param obj - The object to serialize
 * @returns The serialized TOML string
 */
export function serializeTomlObject(
  obj: Record<string, unknown>,
  descriptions?: Record<string, TomlMeta>,
): string {
  const sections = Array.from(buildTomlStructure(obj, descriptions).values());
  const output: string[] = [];

  sections.sort((a, b) => {
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    return a.path.join(".").localeCompare(b.path.join("."));
  });

  for (const section of sections) {
    if (section.path.length === 0 && section.lines.length === 0) continue;
    if (output.length > 0) output.push("");
    if (section.path.length > 0) {
      output.push(`[${section.path.map(formatTomlKey).join(".")}]`);
    }
    output.push(...section.lines);
  }

  return output.join("\n");
}
