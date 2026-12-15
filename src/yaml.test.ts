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

  test("round-trips supported values and unusual keys through Bun YAML", async () => {
    const date = new Date("2025-02-03T04:05:06.789Z");
    const Schema = type({
      config: {
        text: "string",
        emptyString: "string",
        true: "string",
        "key: # value": "string",
        boolean: "boolean",
        number: "number",
        nullValue: "null",
        date: "Date",
        array: "unknown[]",
        emptyArray: "unknown[]",
        emptyObject: "object",
        nested: { child: "string" },
      },
    });
    const input = {
      config: {
        text: 'quote " slash \\ newline\n colon: hash# tab\t separators:\u2028\u2029',
        emptyString: "",
        true: "string key",
        "key: # value": "unusual key",
        boolean: false,
        number: 42.5,
        nullValue: null,
        date,
        array: [{ id: 1, values: ["a", true, null] }, [], {}],
        emptyArray: [],
        emptyObject: {},
        nested: { child: "value" },
      },
    };
    const env = makeEnv(Schema, input);
    const config = makeConfig(env, {
      file: "round-trip.yaml",
      dirs: ["."],
      keys: [".config"],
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

    expect(Bun.YAML.parse(writer.toString())).toEqual({
      config: { ...input.config, date: date.toISOString() },
    });
  });

  test("selected nested paths retain their ancestor structure", async () => {
    const Schema = type({
      database: {
        credentials: { password: "string", user: "string" },
        host: "string",
      },
    });
    const env = makeEnv(Schema, {
      database: {
        credentials: { password: "secret", user: "omitted" },
        host: "omitted",
      },
    });
    const config = makeConfig(env, {
      file: "selected.yml",
      dirs: ["."],
      keys: [".database.credentials.password"],
    });

    await generateEnv(
      true,
      "selected",
      config,
      "",
      join(tempDir, "selected.env.ts"),
      tempDir,
      writer,
    );

    expect(Bun.YAML.parse(writer.toString())).toEqual({
      database: { credentials: { password: "secret" } },
    });
  });

  test("headers and descriptions remain valid YAML comments", async () => {
    const Schema = type({
      value: type("string").describe(
        "description\rdescriptionInjected: true\u0000",
      ),
    });
    const env = makeEnv(Schema, { value: "safe" });
    const config = makeConfig(env, {
      file: "comments.yaml",
      dirs: ["."],
      keys: [".value"],
      header: "header\u2028headerInjected: true\u0000",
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

    expect(Bun.YAML.parse(writer.toString())).toEqual({ value: "safe" });
  });

  test("compact-format options are rejected by the public type contract", () => {
    const Schema = type({ value: "string" });
    const env = makeEnv(Schema, { value: "safe" });

    makeConfig(env, {
      file: "config.yaml",
      dirs: ["."],
      keys: [".value"],
      // @ts-expect-error YAML compaction options are not supported
      yaml: { maxCompactItems: 2 },
    });
  });

  test("rejects invalid Date and circular references", async () => {
    const InvalidDateSchema = type({ when: "unknown" });
    const invalidEnv = makeEnv(InvalidDateSchema, {
      when: new Date("invalid-date"),
    });
    const invalidConfig = makeConfig(invalidEnv, {
      file: "invalid-date.yaml",
      dirs: ["."],
      keys: [".when"],
    });
    await expect(
      generateEnv(invalidConfig, {
        dryRun: true,
        envName: "invalid-date",
        outputRoot: tempDir,
        writer,
      }),
    ).rejects.toThrow(/invalid Date/i);

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const CyclicSchema = type({ obj: "unknown" });
    const cyclicEnv = makeEnv(CyclicSchema, { obj: cyclic });
    const cyclicConfig = makeConfig(cyclicEnv, {
      file: "cyclic.yaml",
      dirs: ["."],
      keys: [".obj"],
    });
    await expect(
      generateEnv(cyclicConfig, {
        dryRun: true,
        envName: "cyclic",
        outputRoot: tempDir,
        writer,
      }),
    ).rejects.toThrow(/circular reference in YAML value/i);
  });
});
