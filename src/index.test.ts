import { afterEach, describe, expect, test } from "bun:test";

import {
  envVar,
  getEnvVar,
  getSchemaDescriptions,
  makeConfig,
  makeEnv,
  type,
} from "./index";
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

  test("preserves valid numeric values and falls back for invalid values", () => {
    process.env[TEST_ENV_VAR] = "0";
    expect(getEnvVar(TEST_ENV_VAR, 42)).toBe(0);

    process.env[TEST_ENV_VAR] = "12.5";
    expect(getEnvVar(TEST_ENV_VAR, 42)).toBe(12.5);
    expect(envVar(TEST_ENV_VAR, 42)()).toBe(12.5);

    process.env[TEST_ENV_VAR] = "Infinity";
    expect(getEnvVar(TEST_ENV_VAR, 42)).toBe(42);

    process.env[TEST_ENV_VAR] = "not-a-number";
    expect(getEnvVar(TEST_ENV_VAR, 42)).toBe(42);

    process.env[TEST_ENV_VAR] = "   ";
    expect(getEnvVar(TEST_ENV_VAR, 42)).toBe(42);

    delete process.env[TEST_ENV_VAR];
    expect(getEnvVar(TEST_ENV_VAR, 42)).toBe(42);
  });

  test("recognizes boolean values and falls back for unrecognized values", () => {
    for (const value of ["true", "TRUE", "1"]) {
      process.env[TEST_ENV_VAR] = value;
      expect(getEnvVar(TEST_ENV_VAR, false)).toBe(true);
    }

    for (const value of ["false", "FALSE", "0"]) {
      process.env[TEST_ENV_VAR] = value;
      expect(getEnvVar(TEST_ENV_VAR, true)).toBe(false);
    }

    process.env[TEST_ENV_VAR] = "not-a-boolean";
    expect(getEnvVar(TEST_ENV_VAR, true)).toBe(true);
    expect(envVar(TEST_ENV_VAR, true)()).toBe(true);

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
