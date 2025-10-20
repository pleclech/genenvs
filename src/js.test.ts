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
    // Skip header lines (comments starting with //)
    const contentLines = lines.filter(
      (line) => !line.startsWith("//") && line.trim() !== "",
    );
    return contentLines.join("\n");
  }
}

describe("JavaScript Serialization", () => {
  let tempDir: string;
  let writer: TestWriter;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "js-test-"));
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
      file: "basic-types.js",
      dirs: [tempDir],
      keys: [".string", ".number", ".boolean", ".nullValue"],
    });

    await generateEnv(
      true,
      "basic-types",
      config,
      "  ",
      join(tempDir, "basic-types.js"),
      tempDir,
      writer,
    );

    const output = writer.getContentAfterHeader().trim();
    const expected = `export default {
  string: "hello",
  number: 42,
  boolean: true,
  nullValue: null
};`.trim();

    expect(output).toBe(expected);
  });

  test("Nested Objects - Should maintain object structure", async () => {
    const Schema = type({
      database: type({
        host: "string",
        port: "number",
        credentials: type({
          username: "string",
          password: "string",
        }),
      }),
      runtimeConfig: type({
        port: "number",
        entrypoints: "string[]",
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
      runtimeConfig: {
        port: 3000,
        entrypoints: ["./dist/operations.js"],
      },
    };

    const env = makeEnv(Schema, input);

    const config = makeConfig(env, {
      file: "config.js",
      dirs: [tempDir],
      keys: [".database", ".runtimeConfig"],
    });

    await generateEnv(
      true,
      "config",
      config,
      "  ",
      join(tempDir, "config.js"),
      tempDir,
      writer,
    );

    const output = writer.getContentAfterHeader().trim();
    const expected = `export default {
  database: {
    host: "localhost",
    port: 5432,
    credentials: {
      username: "admin",
      password: "secret"
    }
  },
  runtimeConfig: {
    port: 3000,
    entrypoints: ["./dist/operations.js"]
  }
};`.trim();

    expect(output).toBe(expected);
  });
});
