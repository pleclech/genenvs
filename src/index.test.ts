import { afterEach, describe, expect, test } from "bun:test";

import { printUnifiedHunkDiff } from "./diff";
import {
  envVar,
  getEnvVar,
  getSchemaDescriptions,
  makeConfig,
  makeEnv,
  renderEnv,
  type,
} from "./index";
import { secretEnv, secretEnvVar, setSecretOverrides } from "./secrets";
import type { SchemaNode } from "./types";

const TEST_ENV_VAR = "GENENVS_TEST_VALUE";

afterEach(() => {
  delete process.env[TEST_ENV_VAR];
});

describe("getEnvVar", () => {
  test("returns string values and falls back when unset", () => {
    expect(getEnvVar(TEST_ENV_VAR, "fallback")).toBe("fallback");

    process.env[TEST_ENV_VAR] = "configured";
    expect(getEnvVar(TEST_ENV_VAR, "fallback")).toBe("configured");
  });

  test("preserves valid numeric values and throws on invalid values", () => {
    process.env[TEST_ENV_VAR] = "0";
    expect(getEnvVar(TEST_ENV_VAR, 42)).toBe(0);

    process.env[TEST_ENV_VAR] = "12.5";
    expect(getEnvVar(TEST_ENV_VAR, 42)).toBe(12.5);
    expect(envVar(TEST_ENV_VAR, 42)()).toBe(12.5);

    process.env[TEST_ENV_VAR] = "Infinity";
    expect(() => getEnvVar(TEST_ENV_VAR, 42)).toThrow(
      `invalid numeric environment variable <${TEST_ENV_VAR}>`,
    );

    process.env[TEST_ENV_VAR] = "not-a-number";
    expect(() => getEnvVar(TEST_ENV_VAR, 42)).toThrow(
      `invalid numeric environment variable <${TEST_ENV_VAR}>`,
    );

    process.env[TEST_ENV_VAR] = "   ";
    expect(() => getEnvVar(TEST_ENV_VAR, 42)).toThrow(
      `invalid numeric environment variable <${TEST_ENV_VAR}>`,
    );

    delete process.env[TEST_ENV_VAR];
    expect(getEnvVar(TEST_ENV_VAR, 42)).toBe(42);
  });

  test("recognizes boolean values and throws on unrecognized values", () => {
    for (const value of ["true", "TRUE", "1", " true "]) {
      process.env[TEST_ENV_VAR] = value;
      expect(getEnvVar(TEST_ENV_VAR, false)).toBe(true);
    }

    for (const value of ["false", "FALSE", "0", " 0 "]) {
      process.env[TEST_ENV_VAR] = value;
      expect(getEnvVar(TEST_ENV_VAR, true)).toBe(false);
    }

    process.env[TEST_ENV_VAR] = "not-a-boolean";
    expect(() => getEnvVar(TEST_ENV_VAR, true)).toThrow(
      `invalid boolean environment variable <${TEST_ENV_VAR}>`,
    );
    expect(() => envVar(TEST_ENV_VAR, true)()).toThrow(
      `invalid boolean environment variable <${TEST_ENV_VAR}>`,
    );

    delete process.env[TEST_ENV_VAR];
    expect(getEnvVar(TEST_ENV_VAR, true)).toBe(true);
  });
});

describe("makeEnv", () => {
  test("preserves caller inputs while merging overrides", () => {
    const Schema = type({
      nested: { value: "string" },
      values: "number[]",
    });
    const base = makeEnv(Schema, {
      nested: { value: "base" },
      values: [1, 2],
    });
    const baseSchema = base.$schema;
    const overrides = {
      nested: { value: "override" },
      values: [3],
    };
    const originalOverrides = structuredClone(overrides);

    const merged = makeEnv(Schema, base, overrides);

    expect(base.$schema).toBe(baseSchema);
    expect(base.nested.value).toBe("base");
    expect(base.values).toEqual([1, 2]);
    expect(overrides).toEqual(originalOverrides);
    expect(merged.nested.value).toBe("override");
    expect(merged.values).toEqual([3]);
    expect(merged.values).not.toBe(overrides.values);

    merged.values.push(4);
    expect(overrides.values).toEqual([3]);

    const LooseSchema = type({ value: "string" });
    const StrictSchema = type({ value: "string >= 4" });
    const invalidBase = makeEnv(LooseSchema, { value: "bad" });
    const invalidBaseSchema = invalidBase.$schema;

    expect(() => makeEnv(StrictSchema, invalidBase)).toThrow();
    expect(invalidBase.$schema).toBe(invalidBaseSchema);
    expect(invalidBase.value).toBe("bad");

    const validBase = makeEnv(StrictSchema, { value: "good" });
    const validBaseSchema = validBase.$schema;
    const invalidOverrides = { value: "bad" };
    const originalInvalidOverrides = structuredClone(invalidOverrides);

    expect(() => makeEnv(StrictSchema, validBase, invalidOverrides)).toThrow();
    expect(validBase.$schema).toBe(validBaseSchema);
    expect(validBase.value).toBe("good");
    expect(invalidOverrides).toEqual(originalInvalidOverrides);
  });

  test("merges shared non-cyclic object references across sibling keys", () => {
    const Schema = type({
      primary: { host: "string", port: "number" },
      replica: { host: "string", port: "number" },
    });
    const shared = { host: "db.internal", port: 5432 };

    const merged = makeEnv(
      Schema,
      {
        primary: { host: "init-a", port: 1 },
        replica: { host: "init-b", port: 2 },
      },
      { primary: shared, replica: shared },
    );

    expect(merged.primary).toEqual({ host: "db.internal", port: 5432 });
    expect(merged.replica).toEqual({ host: "db.internal", port: 5432 });
    expect(merged.primary).not.toBe(shared);
    expect(merged.replica).not.toBe(shared);
  });

  test("strips $schema from rest overrides when merging makeEnv outputs", () => {
    const StrictSchema = type({
      "+": "reject",
      host: "string",
      port: "number",
    });
    const base = makeEnv(StrictSchema, { host: "base.internal", port: 5432 });
    const override = makeEnv(StrictSchema, {
      host: "override.internal",
      port: 5433,
    });

    const merged = makeEnv(StrictSchema, base, override);

    expect(merged.host).toBe("override.internal");
    expect(merged.port).toBe(5433);
  });

  test("preserves Date and array leaf types in DeepPartial overrides and DotPaths", () => {
    const Schema = type({
      releasedAt: "Date",
      tags: "string[]",
      nested: {
        label: "string",
      },
    });
    const baseDate = new Date("2026-01-01T00:00:00.000Z");
    const overrideDate = new Date("2026-06-01T00:00:00.000Z");
    const base = makeEnv(Schema, {
      releasedAt: baseDate,
      tags: ["alpha", "beta"],
      nested: { label: "base" },
    });

    const overridden = makeEnv(Schema, base, {
      releasedAt: overrideDate,
      tags: ["gamma"],
    });

    expect(overridden.releasedAt).toEqual(overrideDate);
    expect(overridden.tags).toEqual(["gamma"]);
    expect(overridden.nested.label).toBe("base");

    const cfg = makeConfig(overridden, {
      file: "config.yaml",
      dirs: ["."],
      keys: [".releasedAt", ".tags", ".nested.label"],
    });
    expect(cfg.paths[0].keys).toEqual([
      ".releasedAt",
      ".tags",
      ".nested.label",
    ]);
  });
});

describe("makeConfig", () => {
  test("expands unique files without mutating export options", () => {
    const Schema = type({ value: "string" });
    const env = makeEnv(Schema, { value: "configured" });
    const options = {
      file: "primary.env",
      files: ["secondary.env", "primary.env", "secondary.env"],
      dirs: ["."],
      keys: [".value"] as [".value"],
    };
    const originalOptions = structuredClone(options);

    const config = makeConfig(env, options);

    expect(options).toEqual(originalOptions);
    expect(config.paths.map(({ file }) => file)).toEqual([
      "primary.env",
      "secondary.env",
    ]);
    expect(config.paths.every(({ files }) => files === undefined)).toBe(true);
    expect(config.paths[0]).not.toBe(options);
    expect(config.paths[0]).not.toBe(config.paths[1]);
  });

  test("withEnv returns a new config without mutating the base config", () => {
    const Schema = type({ value: "string" });
    const baseEnv = makeEnv(Schema, { value: "base" });
    const stageEnv = makeEnv(Schema, baseEnv, { value: "stage" });
    const prodEnv = makeEnv(Schema, baseEnv, { value: "prod" });

    const baseConfig = makeConfig(baseEnv, {
      file: "config.env",
      dirs: ["."],
      keys: [".value"],
    });
    const stageConfig = baseConfig.withEnv(stageEnv);
    const prodConfig = baseConfig.withEnv(prodEnv);

    expect(baseConfig.env.value).toBe("base");
    expect(stageConfig.env.value).toBe("stage");
    expect(prodConfig.env.value).toBe("prod");
    expect(stageConfig).not.toBe(baseConfig);
    expect(prodConfig).not.toBe(stageConfig);

    stageConfig.paths[0].dirs.push("extra");
    stageConfig.paths[0].keys.push(".value");
    expect(baseConfig.paths[0].dirs).toEqual(["."]);
    expect(prodConfig.paths[0].dirs).toEqual(["."]);
    expect(prodConfig.paths[0].keys).toEqual([".value"]);
  });
});

describe("getSchemaDescriptions", () => {
  test("extracts shared sub-schemas and chained metadata", () => {
    const SecretStr = type("string").configure({ secret: true });
    const Schema = type({
      a: SecretStr,
      b: SecretStr,
      c: type("string").configure({ secret: true }).describe("desc after"),
      d: type("string").describe("desc before").configure({ secret: true }),
    });
    const env = makeEnv(Schema, { a: "1", b: "2", c: "3", d: "4" });

    expect(getSchemaDescriptions(env.$schema)).toEqual({
      a: { description: "", secret: true },
      b: { description: "", secret: true },
      c: { description: "desc after", secret: true },
      d: { description: "desc before", secret: true },
    });
  });

  test("terminates on cyclic schema nodes while preserving metadata", () => {
    const cyclicNode: SchemaNode = {
      required: [],
    };
    const tokenNode: SchemaNode = {
      meta: { description: "API token", secret: true },
    };
    cyclicNode.required = [
      { key: "token", value: tokenNode },
      { key: "self", value: cyclicNode },
    ];

    expect(getSchemaDescriptions({ json: cyclicNode })).toEqual({
      token: { description: "API token", secret: true },
    });
  });
});

describe("printUnifiedHunkDiff", () => {
  test("reports trailing-newline-only differences instead of emitting empty output", () => {
    const logged: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logged.push(args.join(" "));
    };
    try {
      printUnifiedHunkDiff('HOST="a"', 'HOST="a"\n');
    } finally {
      console.log = originalLog;
    }

    expect(logged).toEqual([
      "@@ -1,1 +1,1 @@",
      '-HOST="a"',
      "\\ No newline at end of file",
      '+HOST="a"',
    ]);
  });
});

describe("getValueFromPath error safety", () => {
  test("does not leak parent values when a path segment is missing", () => {
    const Schema = type({ secretString: "string" });
    const env = makeEnv(Schema, { secretString: "sensitive-parent-value" });
    const config = makeConfig(env, {
      file: "out.env",
      dirs: ["."],
      keys: [".secretString.missing" as ".secretString"],
    });

    let caughtError: unknown;
    try {
      renderEnv(config, {
        generatedAt: new Date(0),
        outputRoot: ".",
        secrets: "redact",
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    expect((caughtError as Error).message).toBe(
      "path segment <missing> not found",
    );
    expect((caughtError as Error).message).not.toContain(
      "sensitive-parent-value",
    );
  });
});

describe("global secretOverrides store", () => {
  test("shares overrides through Symbol.for globalThis slot across module instances", () => {
    const sym = Symbol.for("@atoc/genenvs/secretOverrides");
    const Schema = type({ pass: secretEnv("SHARED_SLOT_PASS") });

    setSecretOverrides(new Map([["SHARED_SLOT_PASS", "from-shared-slot"]]));
    try {
      expect((globalThis as Record<symbol, unknown>)[sym]).toBeInstanceOf(Map);
      const env = makeEnv(Schema, {});
      expect(env.pass).toBe("from-shared-slot");
    } finally {
      setSecretOverrides(null);
    }

    expect((globalThis as Record<symbol, unknown>)[sym]).toBeUndefined();
  });

  test("makeEnv preserves ArkType morphs on provided fields when a refined secretEnvVar is unset", () => {
    const Schema = type({
      port: type("string.digits").pipe((s) => Number(s)),
      nested: {
        timeoutMs: type("string.digits").pipe((s) => Number(s)),
        token: type("string.alphanumeric")
          .configure({ secret: true, sourceEnv: "MORPH_NESTED_TOKEN" })
          .default(secretEnvVar("MORPH_NESTED_TOKEN")),
      },
      url: type("string.url")
        .configure({ secret: true, sourceEnv: "MORPH_DB_URL" })
        .default(secretEnvVar("MORPH_DB_URL")),
    });

    const envUnset = makeEnv(Schema, {
      port: "5432" as never,
      nested: { timeoutMs: "1500" as never } as never,
    });
    expect(typeof envUnset.port).toBe("number");
    expect(envUnset.port).toBe(5432);
    expect(typeof envUnset.nested.timeoutMs).toBe("number");
    expect(envUnset.nested.timeoutMs).toBe(1500);

    const renderedUnset = renderEnv(
      makeConfig(envUnset, {
        file: "config.yaml",
        dirs: ["."],
        keys: [".port", ".nested", ".url"],
      }),
      { generatedAt: new Date(0), outputRoot: ".", secrets: "redact" },
    )[0].content;
    expect(renderedUnset).toContain("port: 5432");
    expect(renderedUnset).toContain("timeoutMs: 1500");
    expect(renderedUnset).toContain('token: "[REDACTED]"');
    expect(renderedUnset).toContain('url: "[REDACTED]"');

    const MorphContainerSchema = type({
      host: type("string").default("localhost"),
      port: "string.numeric.parse",
      secretUrl: type("string.url")
        .configure({ secret: true, sourceEnv: "MORPH_CONTAINER_URL" })
        .default(secretEnvVar("MORPH_CONTAINER_URL")),
    }).pipe((v) => ({ ...v, computed: `${v.host}:${v.port}` }));

    const containerEnv = makeEnv(MorphContainerSchema, {
      port: "8080" as never,
    } as never);
    expect(containerEnv.host).toBe("localhost");
    expect(containerEnv.port).toBe(8080);
    expect(containerEnv.computed).toBe("localhost:8080");

    const renderedComputed = renderEnv(
      makeConfig(containerEnv, {
        file: "computed.yaml",
        dirs: ["."],
        keys: [".computed"],
      }),
      { generatedAt: new Date(0), outputRoot: "." },
    )[0].content;
    expect(renderedComputed).toContain('computed: "localhost:8080"');
  });
});
