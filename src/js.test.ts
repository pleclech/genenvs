import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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
      dirs: ["."],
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
      dirs: ["."],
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

  test.each(["js", "ts"] as const)(
    "%s modules import and round-trip supported values",
    async (extension) => {
      const date = new Date("2025-02-03T04:05:06.789Z");
      const specialString =
        'quote " slash \\ newline\nempty follows:  separators:\u2028\u2029';
      const Schema = type({
        specialString: "string",
        emptyString: "string",
        "not-valid": "string",
        number: "number",
        boolean: "boolean",
        nullValue: "null",
        date: "Date",
        array: "unknown[]",
        emptyArray: "unknown[]",
        emptyObject: "unknown",
        nested: {
          child: {
            selected: "string",
            omitted: "string",
          },
        },
      });
      const env = makeEnv(Schema, {
        specialString,
        emptyString: "",
        "not-valid": "quoted key",
        number: -0,
        boolean: false,
        nullValue: null,
        date,
        array: [{ key: "value", nested: [1, true, null] }, [], {}],
        emptyArray: [],
        emptyObject: {},
        nested: { child: { selected: "kept", omitted: "not exported" } },
      });
      const target = join(tempDir, `round-trip.${extension}`);
      const config = makeConfig(env, {
        file: `round-trip.${extension}`,
        dirs: ["."],
        keys: [
          ".specialString",
          ".emptyString",
          ".not-valid",
          ".number",
          ".boolean",
          ".nullValue",
          ".date",
          ".array",
          ".emptyArray",
          ".emptyObject",
          ".nested.child.selected",
        ],
      });

      await generateEnv(
        false,
        "round-trip",
        config,
        "  ",
        join(tempDir, "round-trip.env.ts"),
        tempDir,
        undefined,
        false,
      );

      const generated = await readFile(target, "utf8");
      const generatedModule = await import(
        `${pathToFileURL(target).href}?test=${crypto.randomUUID()}`
      );

      expect(generatedModule.default).toEqual({
        specialString,
        emptyString: "",
        "not-valid": "quoted key",
        number: -0,
        boolean: false,
        nullValue: null,
        date: date.toISOString(),
        array: [{ key: "value", nested: [1, true, null] }, [], {}],
        emptyArray: [],
        emptyObject: {},
        nested: { child: { selected: "kept" } },
      });
      expect(Object.is(generatedModule.default.number, -0)).toBe(true);
      expect(generated.endsWith(" as const;\n")).toBe(extension === "ts");
    },
  );

  test.each(["js", "ts"] as const)(
    "%s headers and descriptions cannot inject module syntax",
    async (extension) => {
      const Schema = type({
        value: type("string").describe(
          "description\u2028export const descriptionInjected = true",
        ),
      });
      const env = makeEnv(Schema, { value: "safe" });
      const target = join(tempDir, `comments.${extension}`);
      const config = makeConfig(env, {
        file: `comments.${extension}`,
        dirs: ["."],
        keys: [".value"],
        header: "header\rexport const headerInjected = true",
      });

      await generateEnv(
        false,
        "comments",
        config,
        "  ",
        join(tempDir, "comments.env.ts"),
        tempDir,
      );

      const generatedModule = await import(
        `${pathToFileURL(target).href}?test=${crypto.randomUUID()}`
      );

      expect(generatedModule.default).toEqual({ value: "safe" });
      expect(generatedModule.headerInjected).toBeUndefined();
      expect(generatedModule.descriptionInjected).toBeUndefined();
    },
  );

  test("rejects invalid Date and circular references, and escapes comment control characters", async () => {
    const InvalidDateSchema = type({ when: "unknown" });
    const invalidEnv = makeEnv(InvalidDateSchema, {
      when: new Date("invalid-date"),
    });
    const invalidConfig = makeConfig(invalidEnv, {
      file: "invalid-date.js",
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
      file: "cyclic.js",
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
    ).rejects.toThrow(/circular reference in JS value/i);

    const ControlSchema = type({
      value: type("string").describe("safe\u0007bell\u007fend"),
    });
    const controlEnv = makeEnv(ControlSchema, { value: "ok" });
    const controlConfig = makeConfig(controlEnv, {
      file: "control.js",
      dirs: ["."],
      keys: [".value"],
    });
    const controlWriter = new TestWriter();
    await generateEnv(controlConfig, {
      dryRun: true,
      envName: "control",
      outputRoot: tempDir,
      writer: controlWriter,
    });
    expect(controlWriter.toString()).toContain("// safe\\u0007bell\\u007fend");

    const rawObj = JSON.parse('{"__proto__":{"polluted":true}}') as Record<
      string,
      unknown
    >;
    const { serializeJsObject } = await import("./js");
    const serialized = serializeJsObject("JS", [["nested", rawObj]]);
    expect(serialized).toContain('["__proto__"]:');
    expect(serialized).not.toMatch(/(?<!\[")__proto__:/);
  });
});
