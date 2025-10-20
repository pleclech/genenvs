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

describe("ENV Serialization", () => {
  let tempDir: string;
  let writer: TestWriter;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "env-test-"));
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
      file: "basic-types.env",
      dirs: [tempDir],
      keys: [".string", ".number", ".boolean", ".nullValue"],
    });

    await generateEnv(
      true,
      "basic-types",
      config,
      "",
      join(tempDir, "basic-types.env"),
      tempDir,
      writer,
    );

    const output = writer.getContentAfterHeader();
    const expected = [
      'STRING="hello"',
      "NUMBER=42",
      "BOOLEAN=true",
      "NULLVALUE=null",
    ].join("\n");

    expect(output).toBe(expected);
  });

  test("Arrays - Should be serialized as JSON strings", async () => {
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
      file: "arrays.env",
      dirs: [tempDir],
      keys: [".numbers", ".strings", ".mixed", ".empty"],
    });

    await generateEnv(
      true,
      "arrays",
      config,
      "",
      join(tempDir, "arrays.env"),
      tempDir,
      writer,
    );

    const output = writer.getContentAfterHeader();
    const expected = [
      'NUMBERS="[1,2,3]"',
      'STRINGS="[\\"a\\",\\"b\\",\\"c\\"]"',
      'MIXED="[\\"x\\",1,true]"',
      'EMPTY="[]"',
    ].join("\n");

    expect(output).toBe(expected);
  });

  test("Nested Objects - Should flatten with underscore separator", async () => {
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
      file: "nested.env",
      dirs: [tempDir],
      keys: [".database"],
    });

    await generateEnv(
      true,
      "nested",
      config,
      "",
      join(tempDir, "nested.env"),
      tempDir,
      writer,
    );

    const output = writer.getContentAfterHeader();
    const expected = [
      'DATABASE_HOST="localhost"',
      "DATABASE_PORT=5432",
      'DATABASE_CREDENTIALS_USERNAME="admin"',
      'DATABASE_CREDENTIALS_PASSWORD="secret"',
    ].join("\n");

    expect(output).toBe(expected);
  });

  test("Mixed Format - Complex structures with arrays and nested objects", async () => {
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
      file: "mixed.env",
      dirs: [tempDir],
      keys: [".app"],
    });

    await generateEnv(
      true,
      "mixed",
      config,
      "",
      join(tempDir, "mixed.env"),
      tempDir,
      writer,
    );

    const output = writer.getContentAfterHeader();
    const expected = [
      'APP_NAME="test-app"',
      'APP_VERSION="1.0.0"',
      'APP_FEATURES="[\\"auth\\",\\"api\\",\\"logs\\"]"',
      'APP_DATABASE_HOSTS="[{\\"host\\":\\"primary\\",\\"port\\":5432},{\\"host\\":\\"replica\\",\\"port\\":5433}]"',
      "APP_DATABASE_SETTINGS_TIMEOUT=1000",
      "APP_DATABASE_SETTINGS_RETRIES=3",
    ].join("\n");

    expect(output).toBe(expected);
  });

  test("Prefixed Variables - Should add prefix to all variables", async () => {
    const Schema = type({
      host: "string",
      port: "number",
      settings: type({
        debug: "boolean",
        mode: "string",
      }),
    });

    const input = {
      host: "localhost",
      port: 8080,
      settings: {
        debug: true,
        mode: "development",
      },
    };

    const env = makeEnv(Schema, input);

    const config = makeConfig(env, {
      file: "prefixed.env",
      dirs: [tempDir],
      keys: [".host", ".port", ".settings"],
      prefix: "MYAPP",
    });

    await generateEnv(
      true,
      "prefixed",
      config,
      "",
      join(tempDir, "prefixed.env"),
      tempDir,
      writer,
    );

    const output = writer.getContentAfterHeader();
    const expected = [
      'MYAPP_HOST="localhost"',
      "MYAPP_PORT=8080",
      "MYAPP_SETTINGS_DEBUG=true",
      'MYAPP_SETTINGS_MODE="development"',
    ].join("\n");

    expect(output).toBe(expected);
  });
});
