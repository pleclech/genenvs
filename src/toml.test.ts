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

  getContentAfterHeader(): string {
    const lines = this.content.join("").split("\n");
    // Skip header lines (comments starting with #)
    const contentLines = lines.filter(
      (line) => !line.startsWith("#") && line.trim() !== "",
    );
    return contentLines.join("\n");
  }
}

// Helper to normalize TOML for comparison
function normalizeToml(toml: string): string {
  return toml
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join("\n");
}

describe("TOML Serialization", () => {
  let tempDir: string;
  let writer: TestWriter;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "toml-test-"));
    writer = new TestWriter();
  });

  test("Basic Types - Primitives should be properly formatted", async () => {
    const Schema = type({
      string: "string",
      number: "number",
      boolean: "boolean",
      nullValue: "null",
    });

    const input = {
      string: "hello",
      number: 42,
      boolean: true,
      nullValue: null,
    };

    const env = makeEnv(Schema, input);

    const config = makeConfig(env, {
      file: "basic-types.toml",
      dirs: [tempDir],
      keys: [".string", ".number", ".boolean", ".nullValue"],
    });

    await generateEnv(
      true,
      "basic-types",
      config,
      "",
      join(tempDir, "basic-types.toml"),
      tempDir,
      writer,
    );

    const output = normalizeToml(writer.getContentAfterHeader());
    const expected = normalizeToml(`
            string = "hello"
            number = 42
            boolean = true
            nullValue = null
        `);

    expect(output).toBe(expected);
  });

  test("Arrays - Should handle different types of arrays", async () => {
    const Schema = type({
      numbers: "number[]",
      strings: "string[]",
      mixed: "(string|number|boolean)[]",
      empty: "(string|number|boolean)[]",
    });

    const input = {
      numbers: [1, 2, 3],
      strings: ["a", "b", "c"],
      mixed: ["x", 1, true],
      empty: [] as (string | number | boolean)[],
    };

    const env = makeEnv(Schema, input);

    const config = makeConfig(env, {
      file: "arrays.toml",
      dirs: [tempDir],
      keys: [".numbers", ".strings", ".mixed", ".empty"],
    });

    await generateEnv(
      true,
      "arrays",
      config,
      "",
      join(tempDir, "arrays.toml"),
      tempDir,
      writer,
    );

    const output = normalizeToml(writer.getContentAfterHeader());
    const expected = normalizeToml(`
            numbers = [1, 2, 3]
            strings = ["a", "b", "c"]
            mixed = ["x", 1, true]
            empty = []
        `);

    expect(output).toBe(expected);
  });

  test("Nested Objects - Should handle nested structures", async () => {
    const Schema = type({
      database: type({
        host: "string",
        port: "number",
        credentials: type({
          username: "string",
          password: "string",
        }),
      }),
    });

    const input = {
      database: {
        host: "localhost",
        port: 5432,
        credentials: {
          username: "admin",
          password: "secret",
        },
      },
    };

    const env = makeEnv(Schema, input);

    const config = makeConfig(env, {
      file: "nested.toml",
      dirs: [tempDir],
      keys: [".database"],
    });

    await generateEnv(
      true,
      "nested",
      config,
      "",
      join(tempDir, "nested.toml"),
      tempDir,
      writer,
    );

    const output = normalizeToml(writer.getContentAfterHeader());
    const expected = normalizeToml(`
            [database]
            host = "localhost"
            port = 5432
            [database.credentials]
            username = "admin"
            password = "secret"
        `);

    expect(output).toBe(expected);
  });

  test("Array of Objects - Should format arrays containing objects", async () => {
    const Schema = type({
      servers: type("object[]"),
    });

    const input = {
      servers: [
        { host: "server1", port: 8080 },
        { host: "server2", port: 8081 },
      ],
    };

    const env = makeEnv(Schema, input);

    const config = makeConfig(env, {
      file: "array-objects.toml",
      dirs: [tempDir],
      keys: [".servers"],
    });

    await generateEnv(
      true,
      "array-objects",
      config,
      "",
      join(tempDir, "array-objects.toml"),
      tempDir,
      writer,
    );

    const output = normalizeToml(writer.getContentAfterHeader());
    const expected = normalizeToml(`
            servers = [{ host: "server1", port: 8080 }, { host: "server2", port: 8081 }]
        `);

    expect(output).toBe(expected);
  });

  test("Mixed Format - Complex nested structures with arrays", async () => {
    const Schema = type({
      app: type({
        name: "string",
        version: "string",
        features: "string[]",
        database: type({
          hosts: type("object[]"),
          settings: type({
            timeout: "number",
            retries: "number",
          }),
        }),
      }),
    });

    const input = {
      app: {
        name: "test-app",
        version: "1.0.0",
        features: ["auth", "api", "logs"],
        database: {
          hosts: [
            { host: "primary", port: 5432 },
            { host: "replica", port: 5433 },
          ],
          settings: {
            timeout: 1000,
            retries: 3,
          },
        },
      },
    };

    const env = makeEnv(Schema, input);

    const config = makeConfig(env, {
      file: "mixed.toml",
      dirs: [tempDir],
      keys: [".app"],
    });

    await generateEnv(
      true,
      "mixed",
      config,
      "",
      join(tempDir, "mixed.toml"),
      tempDir,
      writer,
    );

    const output = normalizeToml(writer.getContentAfterHeader());
    const expected = normalizeToml(`
            [app]
            name = "test-app"
            version = "1.0.0"
            features = ["auth", "api", "logs"]
            [app.database]
            hosts = [{ host: "primary", port: 5432 }, { host: "replica", port: 5433 }]
            [app.database.settings]
            timeout = 1000
            retries = 3
        `);

    expect(output).toBe(expected);
  });
});
