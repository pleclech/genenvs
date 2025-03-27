import { describe, expect, test, beforeEach } from "bun:test";
import { makeConfig, makeEnv, type, generateEnv } from "./index";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Simple string writer for testing
class TestWriter {
	private content: string[] = [];

	write(chunk: string): boolean {
		this.content.push(chunk);
		return true;
	}

	toString(): string {
		return this.content.join("");
	}
}

describe("Config Generation", () => {
	const TestSchema = type({
		database: type({
			port: "number",
			hostname: "string",
			credentials: type({
				username: "string",
				password: "string",
			}),
			options: type({
				timeout: "number",
				retries: "number",
			}),
			features: "string[]",
		}),
		app: type({
			name: "string",
			port: "number",
			env: "string",
		}),
	});

	const testEnv = makeEnv(TestSchema, {
		database: {
			port: 5432,
			hostname: "localhost",
			credentials: {
				username: "test_user",
				password: "test_pass",
			},
			options: {
				timeout: 3000,
				retries: 3,
			},
			features: ["feature1", "feature2"],
		},
		app: {
			name: "test-app",
			port: 3000,
			env: "development",
		},
	});

	let tempDir: string;
	let writer: TestWriter;

	beforeEach(async () => {
		// Create a temporary directory for test files
		tempDir = await mkdtemp(join(tmpdir(), "genenvs-test-"));
		writer = new TestWriter();
	});

	test("YAML generation", async () => {
		const config = makeConfig(testEnv, {
			file: "config.yaml",
			dirs: [tempDir],
			keys: [".database", ".app"],
		});

		await generateEnv(
			true,
			config,
			"",
			join(tempDir, "config.yaml"),
			tempDir,
			writer,
		);

		const output = writer.toString().split("\n\n")[1];
		const expectedYaml = `app:
  name: "test-app"
  port: 3000
  env: "development"
database:
  port: 5432
  hostname: "localhost"
  credentials:
    username: "test_user"
    password: "test_pass"
  options:
    timeout: 3000
    retries: 3
  features: ["feature1", "feature2"]`;

		expect(output.trim()).toBe(expectedYaml);
	});

	test("TOML generation", async () => {
		const config = makeConfig(testEnv, {
			file: "config.toml",
			dirs: [tempDir],
			keys: [".database", ".app"],
		});

		await generateEnv(
			true,
			config,
			"",
			join(tempDir, "config.toml"),
			tempDir,
			writer,
		);

		const output = writer.toString().split("\n\n")[1];
		const expectedToml = `[app]
name = "test-app"
port = 3000
env = "development"

[database]
port = 5432
hostname = "localhost"

[database.credentials]
username = "test_user"
password = "test_pass"

[database.options]
timeout = 3000
retries = 3

features = ["feature1", "feature2"]`;

		expect(output.trim()).toBe(expectedToml);
	});

	test("ENV generation", async () => {
		const config = makeConfig(testEnv, {
			file: ".env",
			dirs: [tempDir],
			keys: [".database.credentials", ".app"],
		});

		await generateEnv(true, config, "", join(tempDir, ".env"), tempDir, writer);

		const output = writer.toString().split("\n\n")[1];
		const expectedEnv = `APP_NAME="test-app"
APP_PORT=3000
APP_ENV="development"
DATABASE_CREDENTIALS_USERNAME="test_user"
DATABASE_CREDENTIALS_PASSWORD="test_pass"`;

		expect(output.trim()).toBe(expectedEnv);
	});

	test("Compact vs Multiline arrays", async () => {
		const ArrayTestSchema = type({
			small: "string[]",
			large: "string[]",
		});

		const arrayTestEnv = makeEnv(ArrayTestSchema, {
			small: ["one", "two"],
			large: ["one", "two", "three", "four", "five"],
		});

		const config = makeConfig(arrayTestEnv, {
			file: "arrays.yaml",
			dirs: [tempDir],
			keys: [".small", ".large"],
		});

		await generateEnv(
			true,
			config,
			"",
			join(tempDir, "arrays.yaml"),
			tempDir,
			writer,
		);

		const output = writer.toString().split("\n\n")[1];
		const expectedYaml = `large:
  - "one"
  - "two"
  - "three"
  - "four"
  - "five"
small: ["one", "two"]`;

		expect(output.trim()).toBe(expectedYaml);
	});

	test("Nested object indentation", async () => {
		const NestedSchema = type({
			level1: type({
				level2: type({
					level3: type({
						value: "string",
					}),
				}),
			}),
		});

		const nestedEnv = makeEnv(NestedSchema, {
			level1: {
				level2: {
					level3: {
						value: "deep",
					},
				},
			},
		});

		const config = makeConfig(nestedEnv, {
			file: "nested.yaml",
			dirs: [tempDir],
			keys: [".level1"],
		});

		await generateEnv(
			true,
			config,
			"",
			join(tempDir, "nested.yaml"),
			tempDir,
			writer,
		);

		const output = writer.toString().split("\n\n")[1];
		const expectedYaml = `level1:
  level2:
    level3:
      value: "deep"`;

		expect(output.trim()).toBe(expectedYaml);
	});
});

describe("Edge Cases", () => {
	let tempDir: string;
	let writer: TestWriter;

	beforeEach(async () => {
		tempDir = await mkdtemp(join(tmpdir(), "genenvs-test-"));
		writer = new TestWriter();
	});

	test("Empty objects and arrays", async () => {
		const EmptySchema = type({
			emptyObject: type("object"),
			emptyArray: type("string[]"),
			nestedEmpty: type({
				object: type("object"),
				array: type("string[]"),
			}),
		});

		const emptyEnv = makeEnv(EmptySchema, {
			emptyObject: {},
			emptyArray: [],
			nestedEmpty: {
				object: {},
				array: [],
			},
		});

		const config = makeConfig(emptyEnv, {
			file: "empty.yaml",
			dirs: [tempDir],
			keys: [".emptyObject", ".emptyArray", ".nestedEmpty"],
		});

		await generateEnv(
			true,
			config,
			"",
			join(tempDir, "empty.yaml"),
			tempDir,
			writer,
		);

		const output = writer.toString().split("\n\n")[1];
		const expectedYaml = `emptyArray: []
emptyObject: {}
nestedEmpty:
  object: {}
  array: []`;

		expect(output.trim()).toBe(expectedYaml);
	});

	test("Special characters in keys and values", async () => {
		const SpecialSchema = type({
			"special-key": "string",
			"key:with:colons": "string",
			"key with spaces": "string",
			values: type({
				withQuotes: "string",
				withNewlines: "string",
				withSpecialChars: "string",
			}),
		});

		const specialEnv = makeEnv(SpecialSchema, {
			"special-key": "value-with-dashes",
			"key:with:colons": "value:with:colons",
			"key with spaces": "value with spaces",
			values: {
				withQuotes: "Contains \"quotes\" and 'apostrophes'",
				withNewlines: "Line 1\nLine 2\nLine 3",
				withSpecialChars: "!@#$%^&*()",
			},
		});

		const config = makeConfig(specialEnv, {
			file: "special.yaml",
			dirs: [tempDir],
			keys: [".special-key", ".key:with:colons", ".key with spaces", ".values"],
		});

		await generateEnv(
			true,
			config,
			"",
			join(tempDir, "special.yaml"),
			tempDir,
			writer,
		);

		const output = writer.toString().split("\n\n")[1];
		const expectedYaml = `"key with spaces": "value with spaces"
"key:with:colons": "value:with:colons"
"special-key": "value-with-dashes"
values:
  withQuotes: "Contains \\"quotes\\" and 'apostrophes'"
  withNewlines: "Line 1\\nLine 2\\nLine 3"
  withSpecialChars: "!@#$%^&*()"`;

		expect(output.trim()).toBe(expectedYaml);
	});

	test("Mixed types in arrays", async () => {
		const MixedSchema = type({
			mixedArray: "(string|number|boolean)[]",
			objectArray: type("object[]"),
		});

		const mixedEnv = makeEnv(MixedSchema, {
			mixedArray: ["string", 42, true, false, -123.45],
			objectArray: [
				{ id: 1, name: "first" },
				{ id: 2, name: "second" },
				{ id: 3, name: "third" },
			],
		});

		const config = makeConfig(mixedEnv, {
			file: "mixed.yaml",
			dirs: [tempDir],
			keys: [".mixedArray", ".objectArray"],
		});

		await generateEnv(
			true,
			config,
			"",
			join(tempDir, "mixed.yaml"),
			tempDir,
			writer,
		);

		const output = writer.toString().split("\n\n")[1];
		const expectedYaml = `mixedArray:
  - "string"
  - 42
  - true
  - false
  - -123.45
objectArray:
  -
    id: 1
    name: "first"
  -
    id: 2
    name: "second"
  -
    id: 3
    name: "third"`;

		expect(output.trim()).toBe(expectedYaml);
	});

	test("Date handling", async () => {
		const DateSchema = type({
			created: type("string"),
			dates: type("string[]"),
			nested: type({
				updated: type("string"),
			}),
		});

		const now = new Date("2024-03-27T12:00:00Z");
		const yesterday = new Date("2024-03-26T12:00:00Z");
		const tomorrow = new Date("2024-03-28T12:00:00Z");

		const dateEnv = makeEnv(DateSchema, {
			created: now.toISOString(),
			dates: [
				yesterday.toISOString(),
				now.toISOString(),
				tomorrow.toISOString(),
			],
			nested: {
				updated: now.toISOString(),
			},
		});

		const config = makeConfig(dateEnv, {
			file: "dates.yaml",
			dirs: [tempDir],
			keys: [".created", ".dates", ".nested"],
		});

		await generateEnv(
			true,
			config,
			"",
			join(tempDir, "dates.yaml"),
			tempDir,
			writer,
		);

		const output = writer.toString().split("\n\n")[1];
		const expectedYaml = `created: "2024-03-27T12:00:00.000Z"
dates:
  - "2024-03-26T12:00:00.000Z"
  - "2024-03-27T12:00:00.000Z"
  - "2024-03-28T12:00:00.000Z"
nested:
  updated: "2024-03-27T12:00:00.000Z"`;

		expect(output.trim()).toBe(expectedYaml);
	});

	test("Null and undefined values", async () => {
		const NullSchema = type({
			nullValue: type("string|number|null"),
			undefinedValue: type("string|number|null"),
			nested: type({
				nullArray: type("(string|number|null)[]"),
				mixedArray: type("(string|number|null)[]"),
			}),
		});

		const nullEnv = makeEnv(NullSchema, {
			nullValue: null,
			undefinedValue: null,
			nested: {
				nullArray: [null, null],
				mixedArray: ["value", null, 42, null],
			},
		});

		const config = makeConfig(nullEnv, {
			file: "null.yaml",
			dirs: [tempDir],
			keys: [".nullValue", ".undefinedValue", ".nested"],
		});

		await generateEnv(
			true,
			config,
			"",
			join(tempDir, "null.yaml"),
			tempDir,
			writer,
		);

		const output = writer.toString().split("\n\n")[1];
		const expectedYaml = `nullValue: null
undefinedValue: null
nested:
  nullArray: [null, null]
  mixedArray:
  - "value"
  - null
  - 42
  - null`;

		expect(output.trim()).toBe(expectedYaml);
	});
});
