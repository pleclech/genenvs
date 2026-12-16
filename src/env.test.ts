import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { generateEnv, makeConfig, makeEnv, renderEnv, type } from "./index";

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

async function loadWithBun(
  file: string,
  keys: string[],
): Promise<Record<string, string | null>> {
  const script = `const keys = ${JSON.stringify(
    keys,
  )}; process.stdout.write(JSON.stringify(Object.fromEntries(keys.map((key) => [key, process.env[key] ?? null]))));`;
  const subprocess = Bun.spawn(
    [process.execPath, `--env-file=${file}`, "-e", script],
    {
      cwd: dirname(file),
      env: {},
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ]);
  if (exitCode !== 0) throw new Error(stderr);
  return JSON.parse(stdout);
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
      dirs: ["."],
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
      dirs: ["."],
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
      `STRINGS='["a","b","c"]'`,
      `MIXED='["x",1,true]'`,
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
      dirs: ["."],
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
      dirs: ["."],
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
      `APP_FEATURES='["auth","api","logs"]'`,
      `APP_DATABASE_HOSTS='[{"host":"primary","port":5432},{"host":"replica","port":5433}]'`,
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
      dirs: ["."],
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

  test("Bun loads special strings and structured values without data loss", async () => {
    const Schema = type({
      quote: "string",
      backslash: "string",
      multiline: "string",
      empty: "string",
      significant: "string",
      number: "number",
      boolean: "boolean",
      nullValue: "null",
      array: "unknown[]",
      object: "object",
      emptyArray: "unknown[]",
      emptyObject: "object",
    });
    const input = {
      quote: `double " and single ' quotes`,
      backslash: String.raw`C:\temp\new\file`,
      multiline: "first line\nsecond line\rthird line",
      empty: "",
      significant: "  #hash = value $GENENVS_MISSING  ",
      number: 42.5,
      boolean: false,
      nullValue: null,
      array: ["a", 1, true],
      object: { nested: "value" },
      emptyArray: [],
      emptyObject: {},
    };
    const env = makeEnv(Schema, input);
    const target = join(tempDir, "round-trip.env");
    const config = makeConfig(env, {
      file: "round-trip.env",
      dirs: ["."],
      keys: [
        ".quote",
        ".backslash",
        ".multiline",
        ".empty",
        ".significant",
        ".number",
        ".boolean",
        ".nullValue",
        ".array",
        ".object",
        ".emptyArray",
        ".emptyObject",
      ],
    });

    await generateEnv(
      false,
      "round-trip",
      config,
      "",
      join(tempDir, "round-trip.env.ts"),
      tempDir,
    );

    const loaded = await loadWithBun(target, [
      "QUOTE",
      "BACKSLASH",
      "MULTILINE",
      "EMPTY",
      "SIGNIFICANT",
      "NUMBER",
      "BOOLEAN",
      "NULLVALUE",
      "ARRAY",
      "OBJECT_NESTED",
      "EMPTYARRAY",
      "EMPTYOBJECT",
    ]);
    expect(loaded).toEqual({
      QUOTE: input.quote,
      BACKSLASH: input.backslash,
      MULTILINE: input.multiline,
      EMPTY: "",
      SIGNIFICANT: input.significant,
      NUMBER: String(input.number),
      BOOLEAN: String(input.boolean),
      NULLVALUE: "null",
      ARRAY: JSON.stringify(input.array),
      OBJECT_NESTED: "value",
      EMPTYARRAY: "[]",
      EMPTYOBJECT: "{}",
    });
  });

  test("selected nested paths are flattened, uppercased, and prefixed once", async () => {
    const Schema = type({
      database: { credentials: { password: "string", user: "string" } },
    });
    const env = makeEnv(Schema, {
      database: { credentials: { password: "secret", user: "ignored" } },
    });
    const target = join(tempDir, "selected.env");
    const config = makeConfig(env, {
      file: "selected.env",
      dirs: ["."],
      keys: [".database.credentials.password"],
      prefix: "APP",
    });

    await generateEnv(
      false,
      "selected",
      config,
      "",
      join(tempDir, "selected.env.ts"),
      tempDir,
    );

    expect(
      await loadWithBun(target, [
        "APP_DATABASE_CREDENTIALS_PASSWORD",
        "APP_APP_DATABASE_CREDENTIALS_PASSWORD",
        "APP_DATABASE_CREDENTIALS_USER",
      ]),
    ).toEqual({
      APP_DATABASE_CREDENTIALS_PASSWORD: "secret",
      APP_APP_DATABASE_CREDENTIALS_PASSWORD: null,
      APP_DATABASE_CREDENTIALS_USER: null,
    });
  });

  test("comments are safe and suppression does not change loaded values", async () => {
    const Schema = type({
      value: type("string").describe(
        "description\rDESCRIPTION_INJECTED=bad\u0000",
      ),
    });
    const env = makeEnv(Schema, { value: "safe" });

    for (const noComments of [false, true]) {
      const target = join(tempDir, `comments-${noComments}.env`);
      const config = makeConfig(env, {
        file: `comments-${noComments}.env`,
        dirs: ["."],
        keys: [".value"],
        header: "header\u2028HEADER_INJECTED=bad\u0000",
      });

      await generateEnv(
        false,
        "comments",
        config,
        "",
        join(tempDir, "comments.env.ts"),
        tempDir,
        undefined,
        noComments,
      );

      expect(
        await loadWithBun(target, [
          "VALUE",
          "DESCRIPTION_INJECTED",
          "HEADER_INJECTED",
        ]),
      ).toEqual({
        VALUE: "safe",
        DESCRIPTION_INJECTED: null,
        HEADER_INJECTED: null,
      });
      const generated = await readFile(target, "utf8");
      expect(generated.includes("#")).toBe(!noComments);
    }
  });

  test("rejects distinct paths that flatten to the same variable name", async () => {
    const Schema = type({
      nested: { a_b: "string" },
      nested_a: { b: "string" },
    });
    const env = makeEnv(Schema, {
      nested: { a_b: "first" },
      nested_a: { b: "second" },
    });
    const target = join(tempDir, "collision.env");
    const config = makeConfig(env, {
      file: "collision.env",
      dirs: ["."],
      keys: [".nested.a_b", ".nested_a.b"],
    });

    await expect(
      generateEnv(
        false,
        "collision",
        config,
        "",
        join(tempDir, "collision.env.ts"),
        tempDir,
      ),
    ).rejects.toThrow(/duplicate ENV key.*NESTED_A_B/i);
    expect(await Bun.file(target).exists()).toBe(false);
  });

  test("preserves descriptions for keys containing underscores", async () => {
    const Schema = type({
      api_key: type("string").describe("Top-level API key"),
      db: {
        max_connections: type("number.integer").describe("Pool size"),
      },
    });
    const env = makeEnv(Schema, {
      api_key: "public-label",
      db: { max_connections: 16 },
    });
    const config = makeConfig(env, {
      file: "underscores.env",
      dirs: ["."],
      keys: [".api_key", ".db.max_connections"],
    });

    await generateEnv(config, {
      dryRun: true,
      envName: "underscores",
      outputRoot: tempDir,
      writer,
    });

    const output = writer.toString();
    expect(output).toContain('# Top-level API key\nAPI_KEY="public-label"');
    expect(output).toContain("# Pool size\nDB_MAX_CONNECTIONS=16");
  });

  test("uppercases lowercase prefix and rejects invalid ENV identifiers", async () => {
    const Schema = type({ host: "string" });
    const env = makeEnv(Schema, { host: "localhost" });
    const lowerPrefixConfig = makeConfig(env, {
      file: "lower.env",
      dirs: ["."],
      keys: [".host"],
      prefix: "app",
    });

    await generateEnv(lowerPrefixConfig, {
      dryRun: true,
      envName: "lower",
      outputRoot: tempDir,
      noEnvComments: true,
      writer,
    });
    expect(writer.toString()).toBe('APP_HOST="localhost"\n');

    const badPrefixConfig = makeConfig(env, {
      file: "bad-prefix.env",
      dirs: ["."],
      keys: [".host"],
      prefix: "APP\nINJECTED=1",
    });
    await expect(
      generateEnv(badPrefixConfig, {
        dryRun: true,
        envName: "bad-prefix",
        outputRoot: tempDir,
        writer,
      }),
    ).rejects.toThrow(/invalid ENV key/);

    const BadKeySchema = type({ "bad-key": "string" });
    const badKeyConfig = makeConfig(makeEnv(BadKeySchema, { "bad-key": "x" }), {
      file: "bad-key.env",
      dirs: ["."],
      keys: [".bad-key"],
    });
    await expect(
      generateEnv(badKeyConfig, {
        dryRun: true,
        envName: "bad-key",
        outputRoot: tempDir,
        writer,
      }),
    ).rejects.toThrow(/invalid ENV key/);
  });

  test("handles double quotes paired with trailing backslash without corrupting subsequent ENV keys", async () => {
    const Schema = type({ first: "string", second: "string" });
    const env = makeEnv(Schema, { first: 'foo"bar\\', second: "ok" });
    const target = join(tempDir, "trailing-backslash.env");
    const config = makeConfig(env, {
      file: "trailing-backslash.env",
      dirs: ["."],
      keys: [".first", ".second"],
    });

    await generateEnv(config, {
      envName: "bs",
      outputRoot: tempDir,
      noEnvComments: true,
    });
    expect(await loadWithBun(target, ["FIRST", "SECOND"])).toEqual({
      FIRST: 'foo"bar\\',
      SECOND: "ok",
    });

    const unquotableConfig = makeConfig(
      makeEnv(Schema, { first: 'foo"bar #cmt\\', second: "ok" }),
      {
        file: "unquotable.env",
        dirs: ["."],
        keys: [".first", ".second"],
      },
    );
    await expect(
      generateEnv(unquotableConfig, {
        dryRun: true,
        envName: "unquotable",
        outputRoot: tempDir,
        writer,
      }),
    ).rejects.toThrow(/Unsupported ENV string/);

    const leadingQuoteConfig = makeConfig(
      makeEnv(Schema, { first: "\"'`", second: "ok" }),
      {
        file: "leading-quote.env",
        dirs: ["."],
        keys: [".first", ".second"],
      },
    );
    await expect(
      generateEnv(leadingQuoteConfig, {
        dryRun: true,
        envName: "leading-quote",
        outputRoot: tempDir,
        writer,
      }),
    ).rejects.toThrow(/Unsupported ENV string/);
  });

  test("rejects carriage returns paired with quotes or backslashes while preserving valid line breaks", async () => {
    const Schema = type({ value: "string" });
    const rejected = ['a"b\rc', "a\\b\rc", 'foo"bar\r\nbaz'];
    for (const val of rejected) {
      const cfg = makeConfig(makeEnv(Schema, { value: val }), {
        file: "cr.env",
        dirs: ["."],
        keys: [".value"],
      });
      await expect(
        generateEnv(cfg, {
          dryRun: true,
          envName: "cr-reject",
          outputRoot: tempDir,
          writer,
        }),
      ).rejects.toThrow(/Unsupported ENV string/);
    }

    const RoundTripSchema = type({ nlWithQuote: "string", plainCr: "string" });
    const target = join(tempDir, "valid-nl-cr.env");
    const validCfg = makeConfig(
      makeEnv(RoundTripSchema, {
        nlWithQuote: 'a"b\nc',
        plainCr: "plain\rline",
      }),
      {
        file: "valid-nl-cr.env",
        dirs: ["."],
        keys: [".nlWithQuote", ".plainCr"],
      },
    );
    await generateEnv(validCfg, {
      envName: "valid-nl-cr",
      outputRoot: tempDir,
      noEnvComments: true,
    });
    expect(await loadWithBun(target, ["NLWITHQUOTE", "PLAINCR"])).toEqual({
      NLWITHQUOTE: 'a"b\nc',
      PLAINCR: "plain\rline",
    });
  });

  test("serializes Date values as clean ISO strings in .env files and rejects invalid Dates", async () => {
    const Schema = type({ scheduledAt: "Date" });
    const target = join(tempDir, "date.env");
    const cfg = makeConfig(
      makeEnv(Schema, { scheduledAt: new Date("2026-12-16T19:00:00.000Z") }),
      {
        file: "date.env",
        dirs: ["."],
        keys: [".scheduledAt"],
      },
    );

    const rendered = renderEnv(cfg, {
      generatedAt: new Date(0),
      outputRoot: tempDir,
      noEnvComments: true,
    });
    expect(rendered[0].content).toBe(
      'SCHEDULEDAT="2026-12-16T19:00:00.000Z"\n',
    );
    expect(rendered[0].variables).toEqual([
      {
        name: "SCHEDULEDAT",
        value: "2026-12-16T19:00:00.000Z",
        secret: false,
      },
    ]);

    await generateEnv(cfg, {
      envName: "date-test",
      outputRoot: tempDir,
      noEnvComments: true,
    });
    expect(await loadWithBun(target, ["SCHEDULEDAT"])).toEqual({
      SCHEDULEDAT: "2026-12-16T19:00:00.000Z",
    });

    const UnknownSchema = type({ scheduledAt: "unknown" });
    const invalidCfg = makeConfig(
      makeEnv(UnknownSchema, { scheduledAt: new Date("invalid") }),
      {
        file: "invalid-date.env",
        dirs: ["."],
        keys: [".scheduledAt"],
      },
    );
    await expect(
      generateEnv(invalidCfg, {
        dryRun: true,
        envName: "invalid-date",
        outputRoot: tempDir,
        writer,
      }),
    ).rejects.toThrow(/invalid Date/i);
  });
});
