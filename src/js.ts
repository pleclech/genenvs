const INDENT = "  ";

interface SerializeOptions {
	indent?: string;
}

/**
 * Converts a value to its JavaScript string representation without formatting
 */
function valueToString(value: unknown): string {
	if (value == null) return "null";

	switch (typeof value) {
		case "string":
			return `"${value.replace(/"/g, '\\"')}"`;
		case "number":
		case "boolean":
			return value.toString();
		case "object":
			if (value instanceof Date) return `"${value.toISOString()}"`;
			if (Array.isArray(value)) {
				return value.length === 0
					? "[]"
					: `[${value.map(valueToString).join(", ")}]`;
			}
			return "{}"; // Empty object placeholder, full objects handled separately
		default:
			return "null";
	}
}

/**
 * Formats an object with proper indentation
 */
function formatObject(
	obj: Record<string, unknown>,
	indent = INDENT,
	level = 0,
): string {
	const entries = Object.entries(obj);
	if (entries.length === 0) return "{}";

	const baseIndent = indent.repeat(level);
	const childIndent = indent.repeat(level + 1);

	const items = entries.map(([key, value]) => {
		const valueStr =
			typeof value === "object" && value !== null && !Array.isArray(value)
				? formatObject(value as Record<string, unknown>, indent, level + 1)
				: valueToString(value);
		return `${childIndent}${key}: ${valueStr}`;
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
export function serializeJsValue(
	value: unknown,
	indent = "",
	isRoot = false,
): string {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return formatObject(value as Record<string, unknown>, indent || INDENT);
	}
	return valueToString(value);
}

/**
 * Serializes an object to a JavaScript module exports statement
 * @param entries - Array of key-value pairs to serialize
 * @param options - Serialization options
 * @returns The serialized JavaScript string
 */
export function serializeJsObject(
	entries: [string, unknown][],
	options?: SerializeOptions,
): string {
	const obj = Object.fromEntries(entries);
	return `export default ${formatObject(obj, options?.indent || INDENT)};`;
}
