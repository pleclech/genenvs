import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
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
    });

    const input = {
      string: "hello",
      number: 42,
      boolean: true,
    };

    const env = makeEnv(Schema, input);

    const config = makeConfig(env, {
      file: "basic-types.toml",
      dirs: ["."],
      keys: [".string", ".number", ".boolean"],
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
        `);

    expect(output).toBe(expected);
    expect(Bun.TOML.parse(writer.toString())).toEqual(input);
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
      dirs: ["."],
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
    expect(Bun.TOML.parse(writer.toString())).toEqual(input);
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
      dirs: ["."],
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
    expect(Bun.TOML.parse(writer.toString())).toEqual(input);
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
      dirs: ["."],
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
            servers = [{ host = "server1", port = 8080 }, { host = "server2", port = 8081 }]
        `);

    expect(output).toBe(expected);
    expect(Bun.TOML.parse(writer.toString())).toEqual(input);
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
      dirs: ["."],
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
            hosts = [{ host = "primary", port = 5432 }, { host = "replica", port = 5433 }]
            [app.database.settings]
            timeout = 1000
            retries = 3
        `);

    expect(output).toBe(expected);
    expect(Bun.TOML.parse(writer.toString())).toEqual(input);
  });

  test("round-trips escaped strings, quoted keys, dates, and nested selections", async () => {
    const date = new Date("2025-02-03T04:05:06.789Z");
    const Schema = type({
      config: {
        "space key": "string",
        'quote"key': "string",
        date: "Date",
        servers: "object[]",
        "table.with.dot": {
          selected: "string",
          omitted: "string",
        },
      },
      nested: {
        child: {
          selected: "string",
          omitted: "string",
        },
      },
    });
    const input = {
      config: {
        "space key":
          'quote " slash \\ winPath:C:\\temp newline\n tab\t delete:\u007f',
        'quote"key': "quoted",
        date,
        servers: [{ "host name": "primary", port: 5432 }],
        "table.with.dot": { selected: "kept", omitted: "included" },
      },
      nested: { child: { selected: "kept", omitted: "not exported" } },
    };
    const env = makeEnv(Schema, input);
    const config = makeConfig(env, {
      file: "round-trip.toml",
      dirs: ["."],
      keys: [".config", ".nested.child.selected"],
    });

    await generateEnv(
      true,
      "round-trip",
      config,
      "",
      join(tempDir, "round-trip.env.ts"),
      tempDir,
      writer,
    );

    expect(writer.toString()).toContain(`date = "${date.toISOString()}"`);
    expect(writer.toString()).toContain("tab\\u0009 delete");

    const parsed = Bun.TOML.parse(writer.toString()) as {
      config: Omit<typeof input.config, "date"> & { date: string };
      nested: { child: { selected: string } };
    };
    expect(parsed.config["space key"]).toBe(input.config["space key"]);
    expect(parsed.config['quote"key']).toBe("quoted");
    expect(parsed.config.date).toBe(date.toISOString());
    expect(parsed.config.servers).toEqual(input.config.servers);
    expect(parsed.config["table.with.dot"]).toEqual(
      input.config["table.with.dot"],
    );
    expect(parsed.nested).toEqual({ child: { selected: "kept" } });
  });

  test("headers and descriptions remain valid TOML comments", async () => {
    const Schema = type({
      value: type("string").describe("description\rextra = false\u0000"),
    });
    const env = makeEnv(Schema, { value: "safe" });
    const config = makeConfig(env, {
      file: "comments.toml",
      dirs: ["."],
      keys: [".value"],
      header: "header\u2028injected = true\u0000",
    });

    await generateEnv(
      true,
      "comments",
      config,
      "",
      join(tempDir, "comments.env.ts"),
      tempDir,
      writer,
    );

    expect(Bun.TOML.parse(writer.toString())).toEqual({ value: "safe" });
  });

  test.each([null, undefined])(
    "rejects the nullish value %p before touching the target",
    async (value) => {
      const Schema = type({ value: "unknown" });
      const env = makeEnv(Schema, { value });
      const config = makeConfig(env, {
        file: "nullish.toml",
        dirs: ["."],
        keys: [".value"],
      });
      const target = join(tempDir, "nullish.toml");
      const generateNullish = () =>
        generateEnv(
          false,
          "nullish",
          config,
          "",
          join(tempDir, "nullish.env.ts"),
          tempDir,
        );

      await expect(generateNullish()).rejects.toThrow(
        /value.*(?:null|undefined)/i,
      );
      expect(await Bun.file(target).exists()).toBe(false);

      await writeFile(target, "keep me");
      await expect(generateNullish()).rejects.toThrow(
        /value.*(?:null|undefined)/i,
      );
      expect(await readFile(target, "utf8")).toBe("keep me");
    },
  );

  test("rejects circular references before touching the target", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const CyclicSchema = type({ obj: "unknown" });
    const env = makeEnv(CyclicSchema, { obj: cyclic });
    const config = makeConfig(env, {
      file: "cyclic.toml",
      dirs: ["."],
      keys: [".obj"],
    });
    await expect(
      generateEnv(config, {
        dryRun: true,
        envName: "cyclic",
        outputRoot: tempDir,
        writer,
      }),
    ).rejects.toThrow(/circular reference in TOML value/i);
  });
});
