import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateEnv, makeConfig, makeEnv, type } from "./index";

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

describe("YAML Serialization", () => {
  let tempDir: string;
  let writer: TestWriter;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "yaml-test-"));
    writer = new TestWriter();
  });

  test("Compact Arrays - Small primitives should use inline format", async () => {
    const Schema = type({
      numbers: "number[]",
      strings: "string[]",
      mixed: "(string|number|boolean)[]",
    });

    const input = {
      numbers: [1, 2],
      strings: ["a", "b"],
      mixed: ["x", 1, true],
    };

    const env = makeEnv(Schema, input);

    const config = makeConfig(env, {
      file: "compact-arrays.yaml",
      dirs: [tempDir],
      keys: [".numbers", ".strings", ".mixed"],
      yaml: {
        maxCompactArrayLength: 3,
      },
    });

    await generateEnv(
      true,
      "compact-arrays",
      config,
      "",
      join(tempDir, "compact-arrays.yaml"),
      tempDir,
      writer,
    );

    const output = writer.toString().split("\n\n")[1];
    const expected = `numbers:
  - 1
  - 2
strings:
  - "a"
  - "b"
mixed:
  - "x"
  - 1
  - true`;

    expect(output.trim()).toBe(expected);
  });

  test("Block Arrays - Large or complex items should use block format", async () => {
    const Schema = type({
      longList: "string[]",
      objectItems: type("object[]"),
    });

    const env = makeEnv(Schema, {
      longList: ["one", "two", "three", "four", "five"],
      objectItems: [
        { id: 1, name: "first" },
        { id: 2, name: "second" },
      ],
    });

    const config = makeConfig(env, {
      file: "block-arrays.yaml",
      dirs: [tempDir],
      keys: [".longList", ".objectItems"],
      yaml: {
        maxCompactArrayLength: 3,
      },
    });

    await generateEnv(
      true,
      "block-arrays",
      config,
      "",
      join(tempDir, "block-arrays.yaml"),
      tempDir,
      writer,
    );

    const output = writer.toString().split("\n\n")[1];
    const expected = `longList:
  - "one"
  - "two"
  - "three"
  - "four"
  - "five"
objectItems:
  - id: 1
    name: "first"
  - id: 2
    name: "second"`;

    expect(output.trim()).toBe(expected);
  });

  test("Compact Objects - Small objects should use inline format", async () => {
    const Schema = type({
      point: type({
        x: "number",
        y: "number",
      }),
      metadata: type({
        id: "string",
        type: "string",
      }),
    });

    const env = makeEnv(Schema, {
      point: { x: 10, y: 20 },
      metadata: { id: "123", type: "test" },
    });

    const config = makeConfig(env, {
      file: "compact-objects.yaml",
      dirs: [tempDir],
      keys: [".point", ".metadata"],
      yaml: {
        maxCompactItems: 2,
      },
    });

    await generateEnv(
      true,
      "compact-objects",
      config,
      "",
      join(tempDir, "compact-objects.yaml"),
      tempDir,
      writer,
    );

    const output = writer.toString().split("\n\n")[1];
    const expected = `point:
  x: 10
  y: 20
metadata:
  id: "123"
  type: "test"`;

    expect(output.trim()).toBe(expected);
  });

  test("Block Objects - Nested or complex objects should use block format", async () => {
    const Schema = type({
      database: type({
        connection: type({
          host: "string",
          port: "number",
        }),
        credentials: type({
          username: "string",
          password: "string",
        }),
        options: type({
          timeout: "number",
          retries: "number",
        }),
      }),
    });

    const env = makeEnv(Schema, {
      database: {
        connection: {
          host: "localhost",
          port: 5432,
        },
        credentials: {
          username: "user",
          password: "pass",
        },
        options: {
          timeout: 3000,
          retries: 3,
        },
      },
    });

    const config = makeConfig(env, {
      file: "block-objects.yaml",
      dirs: [tempDir],
      keys: [".database"],
      yaml: {
        maxCompactItems: 2,
      },
    });

    await generateEnv(
      true,
      "block-objects",
      config,
      "",
      join(tempDir, "block-objects.yaml"),
      tempDir,
      writer,
    );

    const output = writer.toString().split("\n\n")[1];
    const expected = `database:
  connection:
    host: "localhost"
    port: 5432
  credentials:
    username: "user"
    password: "pass"
  options:
    timeout: 3000
    retries: 3`;

    expect(output.trim()).toBe(expected);
  });

  test("Mixed Format - Combination of compact and block styles", async () => {
    const Schema = type({
      simple: type({
        id: "string",
        active: "boolean",
      }),
      complex: type({
        settings: type({
          theme: "string",
          features: "string[]",
        }),
        users: type("object[]"),
      }),
    });

    const env = makeEnv(Schema, {
      simple: { id: "test", active: true },
      complex: {
        settings: {
          theme: "dark",
          features: ["a", "b", "c", "d"],
        },
        users: [
          { id: 1, name: "user1" },
          { id: 2, name: "user2" },
        ],
      },
    });

    const config = makeConfig(env, {
      file: "mixed-format.yaml",
      dirs: [tempDir],
      keys: [".simple", ".complex"],
      yaml: {
        maxCompactItems: 2,
        maxCompactArrayLength: 3,
      },
    });

    await generateEnv(
      true,
      "mixed-format",
      config,
      "",
      join(tempDir, "mixed-format.yaml"),
      tempDir,
      writer,
    );

    const output = writer.toString().split("\n\n")[1];
    const expected = `simple:
  id: "test"
  active: true
complex:
  settings:
    theme: "dark"
    features:
      - "a"
      - "b"
      - "c"
      - "d"
  users:
    - id: 1
      name: "user1"
    - id: 2
      name: "user2"`;

    expect(output.trim()).toBe(expected);
  });

  test("Array Items Compaction - Objects in arrays should follow object compaction rules", async () => {
    const Schema = type({
      simpleObjects: type("object[]"),
      complexObjects: type("object[]"),
    });

    const env = makeEnv(Schema, {
      simpleObjects: [
        { x: 1, y: 2 },
        { x: 3, y: 4 },
      ],
      complexObjects: [
        {
          name: "complex1",
          settings: {
            enabled: true,
            values: [1, 2, 3],
          },
        },
        {
          name: "complex2",
          settings: {
            enabled: false,
            values: [4, 5, 6],
          },
        },
      ],
    });

    const config = makeConfig(env, {
      file: "array-items.yaml",
      dirs: [tempDir],
      keys: [".simpleObjects", ".complexObjects"],
      yaml: {
        maxCompactItems: 2,
        maxCompactArrayLength: 3,
      },
    });

    await generateEnv(
      true,
      "array-items",
      config,
      "",
      join(tempDir, "array-items.yaml"),
      tempDir,
      writer,
    );

    const output = writer.toString().split("\n\n")[1];
    const expected = `simpleObjects:
  - x: 1
    y: 2
  - x: 3
    y: 4
complexObjects:
  - name: "complex1"
    settings:
      enabled: true
      values:
        - 1
        - 2
        - 3
  - name: "complex2"
    settings:
      enabled: false
      values:
        - 4
        - 5
        - 6`;

    expect(output.trim()).toBe(expected);
  });
});
