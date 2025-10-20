// TOML serialization types
export type TomlValue =
  | string
  | number
  | boolean
  | null
  | TomlArray
  | TomlObject;
export type TomlArray = TomlValue[];
export type TomlObject = { [key: string]: TomlValue };

type TomlMeta = {
  description: string;
};

function serializeTomlValue(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return `"${value}"`;
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (Array.isArray(value)) return serializeTomlArray(value);
  if (typeof value === "object")
    return serializeTomlInlineObject(value as TomlObject);
  return "null";
}

function serializeTomlArray(array: unknown[]): string {
  if (array.length === 0) return "[]";
  return `[${array.map(serializeTomlValue).join(", ")}]`;
}

function serializeTomlInlineObject(obj: TomlObject): string {
  const entries = Object.entries(obj)
    .map(([k, v]) => `${k}: ${serializeTomlValue(v)}`)
    .join(", ");
  return `{ ${entries} }`;
}

function buildTomlStructure(
  obj: Record<string, unknown>,
  descriptions?: Record<string, TomlMeta>,
): Map<string, string[]> {
  const sections = new Map<string, string[]>();

  function addSection(path: string, value: unknown) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      const section = sections.get(path) || [];
      if (path === "") {
        section.push(`${String(path)} = ${serializeTomlValue(value)}`);
      }
      sections.set(path, section);
      return;
    }

    const entries = Object.entries(value as Record<string, unknown>);
    for (const [key, val] of entries) {
      const newPath = path ? `${path}.${key}` : key;

      if (typeof val === "object" && val !== null && !Array.isArray(val)) {
        // Create section for nested object
        const section = sections.get(path) || [];
        sections.set(path, section);
        addSection(newPath, val);
      } else {
        // Add value to current section
        const section = sections.get(path) || [];
        const { description } = descriptions?.[newPath] ?? {};
        const comment = description ? `# ${description}\n` : "";
        section.push(`${comment}${key} = ${serializeTomlValue(val)}`);
        sections.set(path, section);
      }
    }
  }

  addSection("", obj);
  return sections;
}

/**
 * Serializes an object to a TOML string
 * @param obj - The object to serialize
 * @returns The serialized TOML string
 */
export function serializeTomlObject(
  obj: Record<string, unknown>,
  descriptions?: Record<string, TomlMeta>,
): string {
  const sections = buildTomlStructure(obj, descriptions);
  const output: string[] = [];

  // Sort sections by path depth and name
  const sortedPaths = Array.from(sections.keys()).sort((a, b) => {
    const depthA = a.split(".").length;
    const depthB = b.split(".").length;
    if (depthA !== depthB) return depthA - depthB;
    return a.localeCompare(b);
  });

  for (const path of sortedPaths) {
    const lines = sections.get(path) || [];
    if (lines.length === 0) continue;

    if (output.length > 0) output.push("");
    if (path) output.push(`[${path}]`);
    output.push(...lines);
  }

  return output.join("\n");
}
