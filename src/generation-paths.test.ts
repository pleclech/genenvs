import { describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  generateEnv,
  generateEnvByName,
  makeConfig,
  makeEnv,
  renderEnv,
  scope,
  secretEnv,
  secretEnvVar,
  trimEnd,
  trimStart,
  type,
} from "./index";
import { resolveSchemaSecretMetadata } from "./schema";
import { redactSecretValue } from "./secrets";

const Schema = type({ value: "unknown" });

function createConfig(
  value: unknown,
  options: {
    file?: string;
    dirs?: string[];
    keys?: string[];
  } = {},
) {
  const env = makeEnv(Schema, { value });

  return makeConfig(env, {
    file: options.file ?? "config.env",
    dirs: options.dirs ?? ["nested"],
    keys: (options.keys ?? [".value"]) as ".value"[],
  });
}

function createSecretConfig(file = "config.yaml") {
  const SecretSchema = type({
    database: {
      username: "string",
      password: type("string").configure({ secret: true }),
    },
  });

  return makeConfig(
    makeEnv(SecretSchema, {
      database: { username: "public", password: "private-value" },
    }),
    {
      file,
      dirs: ["."],
      keys: [".database"],
    },
  );
}

async function generate(
  baseDir: string,
  config: ReturnType<typeof createConfig>,
  options: { dryRun?: boolean; flat?: boolean } = {},
) {
  return generateEnv(
    options.dryRun ?? false,
    "test",
    config,
    "  ",
    path.join(baseDir, "test.env.ts"),
    baseDir,
    undefined,
    true,
    undefined,
    options.flat ?? false,
  );
}

describe("renderEnv", () => {
  test("returns generated artifacts without writing them", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-render-"));
    const target = path.join(outputRoot, "nested/config.env");

    const artifacts = renderEnv(createConfig("memory"), {
      generatedAt: new Date("2026-01-02T03:04:05.000Z"),
      outputRoot,
      sourceModulePath: path.join(outputRoot, "test.env.ts"),
    });

    expect(artifacts).toEqual([
      {
        path: target,
        content:
          "# file generated on: 2026-01-02T03:04:05.000Z - do not edit all modification will be lost !\n\n" +
          'VALUE="memory"\n',
        project: "default",
        format: "env",
        variables: [{ name: "VALUE", value: "memory", secret: false }],
      },
    ]);
    expect(await Bun.file(target).exists()).toBe(false);
  });

  test("rejects selected secret fields unless a policy is explicit", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-secret-reject-"));

    expect(() =>
      renderEnv(createSecretConfig(), {
        generatedAt: new Date(0),
        outputRoot,
      }),
    ).toThrow(
      "secret field <database.password> requires an explicit rendering policy",
    );
  });

  test("redacts nested secret fields without hiding public siblings", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-secret-redact-"));

    const [artifact] = renderEnv(createSecretConfig(), {
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot,
      secrets: "redact",
    });

    expect(Bun.YAML.parse(artifact.content)).toEqual({
      database: { username: "public", password: "[REDACTED]" },
    });
    expect(artifact.content).not.toContain("private-value");
  });

  test("includes secret fields only when explicitly requested", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-secret-include-"));

    const [artifact] = renderEnv(createSecretConfig("config.env"), {
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot,
      secrets: "include",
    });

    expect(artifact.content).toBe(
      'DATABASE_USERNAME="public"\nDATABASE_PASSWORD="private-value"\n',
    );
    expect(artifact.variables).toEqual([
      { name: "DATABASE_USERNAME", value: "public", secret: false },
      { name: "DATABASE_PASSWORD", value: "private-value", secret: true },
    ]);
  });

  test("enforces secret policies for collection and union schema nodes", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-complex-secret-"));
    const secret = type("string").configure({ secret: true });
    const ComplexSecretSchema = type({
      items: type({ password: secret }).array(),
      pair: type(["string", secret]),
      secretsByName: type({ "[string]": secret }),
      token: secret.or("null"),
    });
    const config = makeConfig(
      makeEnv(ComplexSecretSchema, {
        items: [{ password: "private-value" }],
        pair: ["public", "private-pair"],
        secretsByName: { primary: "private-map" },
        token: "private-token",
      }),
      {
        file: "config.env",
        dirs: ["."],
        keys: [".items", ".pair", ".secretsByName", ".token"],
      },
    );

    expect(() =>
      renderEnv(config, { generatedAt: new Date(0), outputRoot }),
    ).toThrow(
      "secret field <items.password> requires an explicit rendering policy",
    );

    const [redacted] = renderEnv(config, {
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot,
      secrets: "redact",
    });
    expect(redacted.content).not.toContain("private-value");
    expect(redacted.content).not.toContain("private-pair");
    expect(redacted.content).not.toContain("private-map");
    expect(redacted.content).not.toContain("private-token");
    expect(redacted.variables).toHaveLength(4);
    expect(
      redacted.variables?.every(
        (variable) => variable.secret && variable.value === "[REDACTED]",
      ),
    ).toBe(true);

    const [included] = renderEnv(config, {
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot,
      secrets: "include",
    });
    expect(included.variables).toHaveLength(4);
    expect(included.variables?.every((variable) => variable.secret)).toBe(true);
  });

  test("rejects unknown secret policies at runtime", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-secret-policy-"));

    expect(() =>
      renderEnv(createSecretConfig(), {
        generatedAt: new Date(0),
        outputRoot,
        // @ts-expect-error JavaScript callers can still pass unknown values.
        secrets: "unknown",
      }),
    ).toThrow("invalid secret rendering policy <unknown>");
  });
});

describe("generation destination safety", () => {
  test("writes nested destinations inside the output root", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-output-"));

    await generate(outputRoot, createConfig("safe"));

    expect(
      await readFile(path.join(outputRoot, "nested/config.env"), "utf8"),
    ).toBe('VALUE="safe"\n');
  });

  test("preserves permissions when replacing an existing file", async () => {
    if (process.platform === "win32") return;

    const outputRoot = await mkdtemp(joinTmp("genenvs-mode-"));
    const target = path.join(outputRoot, "config.env");
    await writeFile(target, "keep me");
    await chmod(target, 0o600);

    await generate(outputRoot, createConfig("replacement", { dirs: ["."] }));

    expect((await stat(target)).mode & 0o7777).toBe(0o600);
    expect(await readFile(target, "utf8")).toBe('VALUE="replacement"\n');
  });

  test("rejects absolute, traversing, and sibling-prefix destinations", async () => {
    const parent = await mkdtemp(joinTmp("genenvs-parent-"));
    const outputRoot = path.join(parent, "output");
    const sibling = path.join(parent, "output-copy");

    const unsafeConfigs = [
      createConfig("unsafe", { dirs: [sibling] }),
      createConfig("unsafe", {
        file: path.join(sibling, "config.env"),
        dirs: ["."],
      }),
      createConfig("unsafe", { dirs: ["../outside"] }),
      createConfig("unsafe", { dirs: ["../output-copy"] }),
      createConfig("unsafe", { file: "../../outside.env", dirs: ["."] }),
    ];

    for (const config of unsafeConfigs) {
      await expect(generate(outputRoot, config)).rejects.toThrow(
        /must be inside the output root|must be relative/,
      );
    }
  });

  test("rejects symlink destinations that escape the output root", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-symlink-root-"));
    const outsideRoot = await mkdtemp(joinTmp("genenvs-symlink-outside-"));
    const outsideTarget = path.join(outsideRoot, "config.env");
    await writeFile(outsideTarget, "keep me");
    await symlink(outsideTarget, path.join(outputRoot, "config.env"));

    await expect(
      generate(outputRoot, createConfig("unsafe", { dirs: ["."] })),
    ).rejects.toThrow(/symbolic link/i);
    expect(await readFile(outsideTarget, "utf8")).toBe("keep me");
  });

  test("rejects overwriting the environment source module", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-source-root-"));
    const sourceModule = path.join(outputRoot, "test.env.ts");
    await writeFile(sourceModule, "export const config = 'keep me';");

    await expect(
      generate(
        outputRoot,
        createConfig("unsafe", { file: "test.env.ts", dirs: ["."] }),
      ),
    ).rejects.toThrow(/source module/i);
    expect(await readFile(sourceModule, "utf8")).toBe(
      "export const config = 'keep me';",
    );

    const siblingModule = path.join(outputRoot, "base.env.ts");
    await writeFile(siblingModule, "export const keep = true;");
    await expect(
      generate(
        outputRoot,
        createConfig("unsafe", { file: "base.env.ts", dirs: ["."] }),
      ),
    ).rejects.toThrow(/\.env\.ts source module/i);
    expect(await readFile(siblingModule, "utf8")).toBe(
      "export const keep = true;",
    );
  });

  test("rejects duplicate destinations created by flat output", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-flat-collision-"));
    const config = createConfig("first", {
      file: "config.js",
      dirs: ["api"],
    });
    config.paths.push(
      ...createConfig("second", {
        file: "config.js",
        dirs: ["web"],
      }).paths,
    );

    await expect(generate(outputRoot, config, { flat: true })).rejects.toThrow(
      /duplicate output destination/i,
    );
    expect(await Bun.file(path.join(outputRoot, "config.js")).exists()).toBe(
      false,
    );
  });

  test("keeps rebased and flat destinations inside their effective roots", async () => {
    const parent = await mkdtemp(joinTmp("genenvs-rebase-"));
    const nestedRoot = path.join(parent, "nested-root");
    const flatRoot = path.join(parent, "flat-root");

    await generate(nestedRoot, createConfig("nested", { dirs: ["app"] }));
    await generate(flatRoot, createConfig("flat", { dirs: ["ignored"] }), {
      flat: true,
    });

    expect(
      await readFile(path.join(nestedRoot, "app/config.env"), "utf8"),
    ).toBe('VALUE="nested"\n');
    expect(await readFile(path.join(flatRoot, "config.env"), "utf8")).toBe(
      'VALUE="flat"\n',
    );
  });

  test("validates dry runs and real generation identically", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-dry-run-"));
    const unsafe = createConfig("unsafe", { dirs: ["../outside"] });

    const errors: string[] = [];
    for (const dryRun of [true, false]) {
      try {
        await generate(outputRoot, unsafe, { dryRun });
      } catch (error) {
        errors.push((error as Error).message);
      }
    }

    expect(errors).toHaveLength(2);
    expect(errors[0]).toBe(errors[1]);
  });

  test("preflights every target before truncating an existing file", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-preflight-"));
    const target = path.join(outputRoot, "config.env");
    await writeFile(target, "keep me");

    const valid = createConfig("safe", { dirs: ["."] });
    const invalid = createConfig("unsafe", {
      file: "invalid.extension",
      dirs: ["."],
    });
    const newTarget = createConfig("safe", {
      file: "new.env",
      dirs: ["."],
    });
    valid.paths.push(...newTarget.paths, ...invalid.paths);

    await expect(generate(outputRoot, valid)).rejects.toThrow(
      "unknown extension",
    );
    expect(await readFile(target, "utf8")).toBe("keep me");
    expect(await Bun.file(path.join(outputRoot, "new.env")).exists()).toBe(
      false,
    );
  });

  test("rejects invalid target types before replacing earlier files", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-target-types-"));
    const firstTarget = path.join(outputRoot, "first.env");
    await writeFile(firstTarget, "keep me");
    await mkdir(path.join(outputRoot, "bad.env"));

    const config = createConfig("replacement", {
      file: "first.env",
      dirs: ["."],
    });
    config.paths.push(
      ...createConfig("unsafe", { file: "bad.env", dirs: ["."] }).paths,
    );

    await expect(generate(outputRoot, config)).rejects.toThrow(/regular file/i);
    expect(await readFile(firstTarget, "utf8")).toBe("keep me");
  });

  test("stages every output before replacing existing files", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;

    const outputRoot = await mkdtemp(joinTmp("genenvs-write-failure-"));
    const firstTarget = path.join(outputRoot, "first.env");
    const restrictedDir = path.join(outputRoot, "restricted");
    await writeFile(firstTarget, "keep me");
    await mkdir(restrictedDir);
    await chmod(restrictedDir, 0o500);

    const config = createConfig("replacement", {
      file: "first.env",
      dirs: ["."],
    });
    config.paths.push(
      ...createConfig("unwritable", {
        file: "second.env",
        dirs: ["restricted"],
      }).paths,
    );

    await expect(generate(outputRoot, config)).rejects.toThrow();
    expect(await readFile(firstTarget, "utf8")).toBe("keep me");
    await chmod(restrictedDir, 0o700);
  });

  test("rejects prototype-control segments without polluting globals", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-prototype-path-"));
    const value = Object.create(null) as Record<string, unknown>;
    value.__proto__ = { polluted: "yes" };
    const config = createConfig(value, {
      file: "config.js",
      dirs: ["."],
      keys: [".value.__proto__.polluted"],
    });

    await expect(generate(outputRoot, config)).rejects.toThrow(
      /unsafe path segment.*__proto__/i,
    );
    expect(
      (Object.prototype as { polluted?: string }).polluted,
    ).toBeUndefined();
  });

  test.each(["js", "yaml", "env"])(
    "rejects unsupported bigint values in %s output",
    async (extension) => {
      const outputRoot = await mkdtemp(joinTmp("genenvs-unsupported-value-"));
      const target = path.join(outputRoot, `config.${extension}`);

      await expect(
        generate(
          outputRoot,
          createConfig(42n, {
            file: `config.${extension}`,
            dirs: ["."],
          }),
        ),
      ).rejects.toThrow(/unsupported .* value.*bigint/i);
      expect(await Bun.file(target).exists()).toBe(false);
    },
  );

  test("missing selections and unsupported values do not truncate targets", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-values-"));
    const target = path.join(outputRoot, "config.env");

    for (const invalid of [
      createConfig("safe", { dirs: ["."], keys: [".missing"] }),
      createConfig(Object.assign({}, { self: null }), { dirs: ["."] }),
    ]) {
      await writeFile(target, "keep me");
      if (
        typeof invalid.env.value === "object" &&
        invalid.env.value !== null &&
        "self" in invalid.env.value
      ) {
        (invalid.env.value as { self: unknown }).self = invalid.env.value;
      }

      await expect(generate(outputRoot, invalid)).rejects.toThrow();
      expect(await readFile(target, "utf8")).toBe("keep me");
    }
  });

  test("stripPrefix unwraps scoped paths across yaml, js, toml, and env while preserving secrets and descriptions", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-strip-prefix-"));
    const ScopedSchema = type({
      api: type({
        database: "string",
        databases: {
          main: {
            host: type("string").describe("Database host"),
            password: type("string").configure({ secret: true }),
          },
        },
      }),
    });
    const env = makeEnv(ScopedSchema, {
      api: {
        database: "main",
        databases: {
          main: { host: "127.0.0.1", password: "db-secret-value" },
        },
      },
    });

    const config = makeConfig(
      env,
      {
        project: "yaml-subkeys",
        file: "db.yaml",
        dirs: ["yaml"],
        stripPrefix: ".api",
        keys: [".api.database", ".api.databases"],
      },
      {
        project: "js-whole",
        file: "db.js",
        dirs: ["js"],
        stripPrefix: ".api",
        keys: [".api"],
      },
      {
        project: "toml-sub",
        file: "db.toml",
        dirs: ["toml"],
        stripPrefix: ".api.databases",
        keys: [".api.databases.main"],
      },
      {
        project: "env-whole",
        file: "db.env",
        dirs: ["env"],
        stripPrefix: ".api",
        keys: [".api"],
      },
    );

    const redacted = renderEnv(config, {
      generatedAt: new Date(0),
      outputRoot,
      secrets: "redact",
    });
    const yamlArtifact = redacted.find((a) => a.project === "yaml-subkeys");
    const jsArtifact = redacted.find((a) => a.project === "js-whole");
    const tomlArtifact = redacted.find((a) => a.project === "toml-sub");
    const envArtifact = redacted.find((a) => a.project === "env-whole");

    expect(Bun.YAML.parse(yamlArtifact?.content ?? "")).toEqual({
      database: "main",
      databases: { main: { host: "127.0.0.1", password: "[REDACTED]" } },
    });
    expect(yamlArtifact?.content).toContain("# Database host");
    expect(jsArtifact?.content).not.toContain("api:");
    expect(jsArtifact?.content).toContain("// Database host");
    expect(jsArtifact?.content).toContain('password: "[REDACTED]"');
    expect(Bun.TOML.parse(tomlArtifact?.content ?? "")).toEqual({
      main: { host: "127.0.0.1", password: "[REDACTED]" },
    });
    expect(envArtifact?.variables).toEqual([
      { name: "DATABASE", value: "main", secret: false },
      {
        name: "DATABASES_MAIN_HOST",
        value: "127.0.0.1",
        secret: false,
        description: "Database host",
      },
      { name: "DATABASES_MAIN_PASSWORD", value: "[REDACTED]", secret: true },
    ]);

    expect(() =>
      renderEnv(config, {
        generatedAt: new Date(0),
        outputRoot,
        projects: ["js-whole"],
        secrets: "error",
      }),
    ).toThrow(/secret field <api\.databases\.main\.password>/);
  });

  test("stripPrefix rejects mismatched prefixes and leaf targets", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-strip-invalid-"));
    const ScopedSchema = type({
      other: "string",
      api: { label: "string" },
    });
    const env = makeEnv(ScopedSchema, {
      other: "x",
      api: { label: "y" },
    });

    expect(() =>
      renderEnv(
        makeConfig(env, {
          file: "a.yaml",
          dirs: ["."],
          stripPrefix: ".api",
          keys: [".other"],
        }),
        { generatedAt: new Date(0), outputRoot },
      ),
    ).toThrow(/does not match stripPrefix/);

    expect(() =>
      renderEnv(
        makeConfig(env, {
          file: "b.yaml",
          dirs: ["."],
          stripPrefix: ".api.label",
          keys: [".api.label"],
        }),
        { generatedAt: new Date(0), outputRoot },
      ),
    ).toThrow(/cannot strip leaf key/);
  });

  test("secretEnv and secretEnvVar redact when unset and fail closed on include", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-secret-env-"));
    const envKey = "GENENVS_TEST_SECRET_API_KEY";
    const original = process.env[envKey];
    delete process.env[envKey];

    try {
      const SecretSchema = type({
        publicName: "string",
        apiKey: secretEnv(envKey),
        explicitKey: type("string")
          .configure({ secret: true })
          .default(secretEnvVar(envKey)),
      });
      const config = makeConfig(makeEnv(SecretSchema, { publicName: "app" }), {
        file: "config.env",
        dirs: ["."],
        keys: [".publicName", ".apiKey", ".explicitKey"],
      });

      expect(() =>
        renderEnv(config, {
          generatedAt: new Date(0),
          outputRoot,
          secrets: "error",
        }),
      ).toThrow(/requires an explicit rendering policy/);

      const [redacted] = renderEnv(config, {
        generatedAt: new Date(0),
        noEnvComments: true,
        outputRoot,
        secrets: "redact",
      });
      expect(redacted.content).toBe(
        'PUBLICNAME="app"\nAPIKEY="[REDACTED]"\nEXPLICITKEY="[REDACTED]"\n',
      );

      expect(() =>
        renderEnv(config, {
          generatedAt: new Date(0),
          outputRoot,
          secrets: "include",
        }),
      ).toThrow(
        `required secret environment variable <${envKey}> for field <apiKey> is not set`,
      );

      process.env[envKey] = "";
      const emptyConfig = makeConfig(
        makeEnv(SecretSchema, { publicName: "app" }),
        {
          file: "config.env",
          dirs: ["."],
          keys: [".publicName", ".apiKey"],
        },
      );
      expect(() =>
        renderEnv(emptyConfig, {
          generatedAt: new Date(0),
          outputRoot,
          secrets: "include",
        }),
      ).toThrow(
        `required secret environment variable <${envKey}> for field <apiKey> is not set`,
      );

      process.env[envKey] = "real-secret-value";
      const resolvedConfig = makeConfig(
        makeEnv(SecretSchema, { publicName: "app" }),
        {
          file: "config.env",
          dirs: ["."],
          keys: [".publicName", ".apiKey", ".explicitKey"],
        },
      );
      const [included] = renderEnv(resolvedConfig, {
        generatedAt: new Date(0),
        noEnvComments: true,
        outputRoot,
        secrets: "include",
      });
      expect(included.content).toBe(
        'PUBLICNAME="app"\nAPIKEY="real-secret-value"\nEXPLICITKEY="real-secret-value"\n',
      );
    } finally {
      if (original === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = original;
      }
    }
  });

  test("secretEnvVar without configure({ secret: true }) still redacts content and variables and rejects error policy", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-secret-var-only-"));
    const envKey = "GENENVS_TEST_UNMARKED_SECRET";
    const original = process.env[envKey];
    delete process.env[envKey];

    try {
      const UnmarkedSchema = type({
        host: "string",
        token: type("string").default(secretEnvVar(envKey)),
      });
      const config = makeConfig(
        makeEnv(UnmarkedSchema, { host: "localhost" }),
        {
          file: "config.env",
          dirs: ["."],
          keys: [".host", ".token"],
        },
      );

      expect(() =>
        renderEnv(config, {
          generatedAt: new Date(0),
          outputRoot,
          secrets: "error",
        }),
      ).toThrow(/requires an explicit rendering policy/);

      const [redacted] = renderEnv(config, {
        generatedAt: new Date(0),
        noEnvComments: true,
        outputRoot,
        secrets: "redact",
      });
      expect(redacted.content).toBe('HOST="localhost"\nTOKEN="[REDACTED]"\n');
      expect(redacted.variables).toEqual([
        { name: "HOST", value: "localhost", secret: false },
        { name: "TOKEN", value: "[REDACTED]", secret: true },
      ]);
    } finally {
      if (original === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = original;
      }
    }
  });

  test("stripPrefix redacts child keys when an entire stripped subtree is marked secret", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-strip-secret-obj-"));
    const SecretObjSchema = type({
      api: type({
        user: "string",
        password: "string",
      }).configure({ secret: true }),
    });
    const config = makeConfig(
      makeEnv(SecretObjSchema, {
        api: { user: "adm", password: "top-secret-password" },
      }),
      {
        file: "db.yaml",
        dirs: ["."],
        stripPrefix: ".api",
        keys: [".api"],
      },
    );

    const [redacted] = renderEnv(config, {
      generatedAt: new Date(0),
      outputRoot,
      secrets: "redact",
    });
    expect(Bun.YAML.parse(redacted.content)).toEqual({
      user: "[REDACTED]",
      password: "[REDACTED]",
    });
    expect(redacted.content).not.toContain("top-secret-password");
  });

  test("renderEnv populates sourceEnv metadata from secretEnv when unset or set", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-source-env-"));
    const envKey = "GENENVS_TEST_SOURCE_ENV";
    const original = process.env[envKey];
    delete process.env[envKey];

    try {
      const SourceEnvSchema = type({
        db: {
          host: "string",
          password: secretEnv(envKey),
        },
      });
      const unsetConfig = makeConfig(
        makeEnv(SourceEnvSchema, { db: { host: "10.0.1.10" } }),
        {
          file: "config.env",
          dirs: ["."],
          keys: [".db.host", ".db.password"],
        },
      );

      const [redacted] = renderEnv(unsetConfig, {
        generatedAt: new Date(0),
        noEnvComments: true,
        outputRoot,
        secrets: "redact",
      });
      expect(redacted.variables).toEqual([
        { name: "DB_HOST", value: "10.0.1.10", secret: false },
        {
          name: "DB_PASSWORD",
          value: "[REDACTED]",
          secret: true,
          sourceEnv: envKey,
        },
      ]);

      process.env[envKey] = "real-db-password";
      const setConfig = makeConfig(
        makeEnv(SourceEnvSchema, { db: { host: "10.0.1.10" } }),
        {
          file: "config.env",
          dirs: ["."],
          keys: [".db.host", ".db.password"],
        },
      );
      const [included] = renderEnv(setConfig, {
        generatedAt: new Date(0),
        noEnvComments: true,
        outputRoot,
        secrets: "include",
      });
      expect(included.variables).toEqual([
        { name: "DB_HOST", value: "10.0.1.10", secret: false },
        {
          name: "DB_PASSWORD",
          value: "real-db-password",
          secret: true,
          sourceEnv: envKey,
        },
      ]);
    } finally {
      if (original === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = original;
      }
    }
  });

  test("secretEnv accepts an optional description and rejects blank env var names", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-secret-desc-"));
    const envKey = "GENENVS_TEST_SECRET_DESC";
    const original = process.env[envKey];
    delete process.env[envKey];

    try {
      expect(() => secretEnvVar("")).toThrow(
        "secret environment variable name must be non-empty",
      );
      expect(() => secretEnv("   ")).toThrow(
        "secret environment variable name must be non-empty",
      );

      const Schema = type({
        db: {
          password: secretEnv(envKey, "Primary database password"),
        },
      });
      const config = makeConfig(makeEnv(Schema, { db: {} }), {
        file: "config.env",
        dirs: ["."],
        keys: [".db.password"],
      });

      const [redacted] = renderEnv(config, {
        generatedAt: new Date(0),
        outputRoot,
        secrets: "redact",
      });
      expect(redacted.content).toContain("# Primary database password\n");
      expect(redacted.variables).toEqual([
        {
          name: "DB_PASSWORD",
          value: "[REDACTED]",
          secret: true,
          sourceEnv: envKey,
          description: "Primary database password",
        },
      ]);
    } finally {
      if (original === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = original;
      }
    }
  });

  test("generateEnv and generateEnvByName accept options objects", async () => {
    const projectDir = await mkdtemp(joinTmp("genenvs-options-api-"));
    const outDir = await mkdtemp(joinTmp("genenvs-options-out-"));
    const Schema = type({ host: "string", port: "number.integer" });
    const env = makeEnv(Schema, { host: "api.internal", port: 8080 });
    const config = makeConfig(env, {
      file: "config.env",
      dirs: ["."],
      keys: [".host", ".port"],
    });

    let dryOutput = "";
    await generateEnv(config, {
      envName: "local",
      outputRoot: outDir,
      dryRun: true,
      noEnvComments: true,
      writer: {
        write(chunk) {
          dryOutput += chunk;
          return true;
        },
      },
    });
    expect(dryOutput).toBe('HOST="api.internal"\nPORT=8080\n');

    await generateEnv(config, {
      envName: "local",
      outputRoot: outDir,
      noEnvComments: true,
    });
    expect(await readFile(path.join(outDir, "config.env"), "utf8")).toBe(
      'HOST="api.internal"\nPORT=8080\n',
    );

    const moduleOutDir = await mkdtemp(joinTmp("genenvs-options-mod-out-"));
    await writeFile(
      path.join(projectDir, "dev.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(path.resolve(import.meta.dir, "index.ts"))};
const Schema = type({ host: "string" });
export const config = makeConfig(makeEnv(Schema, { host: "dev.internal" }), {
  file: "app.env",
  dirs: ["."],
  keys: [".host"],
});
`,
    );

    await generateEnvByName({
      envName: "dev",
      cwd: projectDir,
      outputRoot: moduleOutDir,
      noEnvComments: true,
    });
    expect(await readFile(path.join(moduleOutDir, "app.env"), "utf8")).toBe(
      'HOST="dev.internal"\n',
    );
  });

  test("enforces 0600 permissions on secret-bearing generated files even when replacing 0644 targets", async () => {
    const outDir = await mkdtemp(joinTmp("genenvs-secret-mode-"));
    const SecretSchema = type({
      host: "string",
      token: type("string").configure({ secret: true }),
    });
    const secretConfig = makeConfig(
      makeEnv(SecretSchema, { host: "api.internal", token: "top-secret" }),
      { file: "secret.env", dirs: ["."], keys: [".host", ".token"] },
    );
    const secretTarget = path.join(outDir, "secret.env");

    await generateEnv(secretConfig, {
      envName: "prod",
      outputRoot: outDir,
      noEnvComments: true,
      allowPlaintextSecrets: true,
    });
    expect((await stat(secretTarget)).mode & 0o777).toBe(0o600);

    await chmod(secretTarget, 0o644);
    await generateEnv(secretConfig, {
      envName: "prod",
      outputRoot: outDir,
      noEnvComments: true,
      allowPlaintextSecrets: true,
    });
    expect((await stat(secretTarget)).mode & 0o777).toBe(0o600);

    const PublicSchema = type({ host: "string" });
    const publicConfig = makeConfig(
      makeEnv(PublicSchema, { host: "public.internal" }),
      { file: "public.env", dirs: ["."], keys: [".host"] },
    );
    const publicTarget = path.join(outDir, "public.env");
    await writeFile(publicTarget, "old\n");
    await chmod(publicTarget, 0o644);

    await generateEnv(publicConfig, {
      envName: "prod",
      outputRoot: outDir,
      noEnvComments: true,
    });
    expect((await stat(publicTarget)).mode & 0o777).toBe(0o644);
  });

  test("secretEnvVar works with constrained ArkType schemas when unset and validates when set", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-constrained-secret-"));
    const envKey = "GENENVS_TEST_CONSTRAINED_DB_URL";
    const original = process.env[envKey];
    delete process.env[envKey];

    try {
      const ConstrainedSchema = type({
        port: type("number.integer").default(5432),
        db: {
          host: type("string").default("localhost"),
          url: type("string.url")
            .configure({ secret: true, sourceEnv: envKey })
            .default(secretEnvVar(envKey)),
        },
      });

      const unsetEnv = makeEnv(ConstrainedSchema, { db: {} });
      expect(unsetEnv.port).toBe(5432);
      expect(unsetEnv.db.host).toBe("localhost");

      const unsetConfig = makeConfig(unsetEnv, {
        file: "config.env",
        dirs: ["."],
        keys: [".port", ".db"],
      });

      const [redacted] = renderEnv(unsetConfig, {
        generatedAt: new Date(0),
        noEnvComments: true,
        outputRoot,
        secrets: "redact",
      });
      expect(redacted.content).toBe(
        'PORT=5432\nDB_HOST="localhost"\nDB_URL="[REDACTED]"\n',
      );

      expect(() =>
        renderEnv(unsetConfig, {
          generatedAt: new Date(0),
          outputRoot,
          secrets: "include",
        }),
      ).toThrow(
        `required secret environment variable <${envKey}> for field <db.url> is not set`,
      );

      process.env[envKey] = "not-a-url";
      expect(() => makeEnv(ConstrainedSchema, { db: {} })).toThrow(
        /must be a URL string/,
      );

      process.env[envKey] = "https://db.example.com:5432/app";
      const validConfig = makeConfig(makeEnv(ConstrainedSchema, { db: {} }), {
        file: "config.env",
        dirs: ["."],
        keys: [".port", ".db"],
      });
      const [included] = renderEnv(validConfig, {
        generatedAt: new Date(0),
        noEnvComments: true,
        outputRoot,
        secrets: "include",
      });
      expect(included.content).toBe(
        'PORT=5432\nDB_HOST="localhost"\nDB_URL="https://db.example.com:5432/app"\n',
      );
    } finally {
      if (original === undefined) {
        delete process.env[envKey];
      } else {
        process.env[envKey] = original;
      }
    }
  });

  test("trimStart and trimEnd handle empty char without looping", () => {
    expect(trimStart("abc", "")).toBe("abc");
    expect(trimEnd("abc", "")).toBe("abc");
  });

  test("redacts root and nested pattern-index secret fields and supports null-prototype env objects", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-pattern-secret-"));
    const PatternSchema = type({
      host: "string",
      "[/^SEC_/]": type("string").configure({ secret: true }),
      dyn: {
        pub: "string",
        "[/^API_/]": type("string").configure({ secret: true }),
      },
    });
    const env = makeEnv(PatternSchema, {
      host: "localhost",
      SEC_TOKEN: "TOP_SECRET_ROOT",
      dyn: {
        pub: "ok",
        API_KEY: "TOP_SECRET_NESTED",
      },
    });
    const nullProtoEnv: typeof env = Object.assign(Object.create(null), env, {
      $schema: env.$schema,
    });
    const config = makeConfig(nullProtoEnv, {
      file: "config.yaml",
      dirs: ["."],
      keys: [".host", ".SEC_TOKEN", ".dyn"],
    });

    expect(() =>
      renderEnv(config, {
        generatedAt: new Date(0),
        outputRoot,
        secrets: "error",
      }),
    ).toThrow(/requires an explicit rendering policy/);

    const [redacted] = renderEnv(config, {
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot,
      secrets: "redact",
    });
    expect(Bun.YAML.parse(redacted.content)).toEqual({
      host: "localhost",
      SEC_TOKEN: "[REDACTED]",
      dyn: {
        pub: "ok",
        API_KEY: "[REDACTED]",
      },
    });
  });

  test("redacts index-signature secrets inside arrays and strips __proto__ in makeEnv", async () => {
    const outputRoot = await mkdtemp(joinTmp("genenvs-arr-index-secret-"));
    const ArrayIndexSchema = type({
      items: type({
        pub: "string",
        "[/^api/]": type("string").configure({ secret: true }),
      }).array(),
    });
    const env = makeEnv(ArrayIndexSchema, {
      items: [{ pub: "visible", apiKey: "LEAKED_INDEX_IN_ARRAY" }],
    });
    const config = makeConfig(env, {
      file: "config.yaml",
      dirs: ["."],
      keys: [".items"],
    });

    expect(() =>
      renderEnv(config, {
        generatedAt: new Date(0),
        outputRoot,
        secrets: "error",
      }),
    ).toThrow(/requires an explicit rendering policy/);

    const [redacted] = renderEnv(config, {
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot,
      secrets: "redact",
    });
    expect(Bun.YAML.parse(redacted.content)).toEqual({
      items: [{ pub: "visible", apiKey: "[REDACTED]" }],
    });

    const ProtoSchema = type({ metadata: "object" });
    const parsedInput = JSON.parse(
      '{"metadata":{"__proto__":{"polluted":true},"ok":"yes"}}',
    ) as { metadata: Record<string, unknown> };
    const safeEnv = makeEnv(ProtoSchema, parsedInput);
    expect(Object.hasOwn(safeEnv.metadata, "__proto__")).toBe(false);
    expect(
      (safeEnv.metadata as { polluted?: boolean }).polluted,
    ).toBeUndefined();
    expect(safeEnv.metadata).toEqual({ ok: "yes" });
  });

  test("rejects a symlinked outputRoot itself", async () => {
    const realOutside = await mkdtemp(joinTmp("genenvs-root-outside-"));
    const parentDir = await mkdtemp(joinTmp("genenvs-root-parent-"));
    const symlinkRoot = path.join(parentDir, "linked-out");
    await symlink(realOutside, symlinkRoot);

    await expect(
      generate(symlinkRoot, createConfig("safe", { dirs: ["."] })),
    ).rejects.toThrow(/must not be a symbolic link/i);
    expect(
      await readFile(path.join(realOutside, "config.env"), "utf8").catch(
        () => null,
      ),
    ).toBeNull();
  });

  test("makeEnv rejects nullish input via validation error instead of TypeError", () => {
    const NullCheckSchema = type({ a: "string" });
    expect(() =>
      makeEnv(NullCheckSchema, null as unknown as { a: string }),
    ).toThrow(/Environment validation errors|must be an object/);
  });

  test("preserves missing secret markers and sibling defaults inside arrays, records, and union branches for constrained secretEnvVar", () => {
    const ComplexSchema = type({
      items: type({
        url: type("string.url")
          .configure({ secret: true, sourceEnv: "ITEM_URL" })
          .default(secretEnvVar("ITEM_URL")),
        tag: type("string").default("v1"),
      }).array(),
      services: {
        "[string]": {
          url: type("string.url")
            .configure({ secret: true, sourceEnv: "SVC_URL" })
            .default(secretEnvVar("SVC_URL")),
          host: type("string").default("localhost"),
        },
      },
      mode: type({
        kind: '"token"',
        secret: type("string.url")
          .configure({ secret: true, sourceEnv: "MODE_URL" })
          .default(secretEnvVar("MODE_URL")),
      }).or({ kind: '"none"' }),
    });

    const complexEnv = makeEnv(ComplexSchema, {
      items: [{} as { url: string; tag: string }],
      services: { billing: {} as { url: string; host: string } },
      mode: { kind: "token" } as { kind: "token"; secret: string },
    });

    const redactedCfg = makeConfig(complexEnv, {
      file: "config.yaml",
      dirs: ["."],
      keys: [".items", ".services", ".mode"],
    });
    const [redactedArtifact] = renderEnv(redactedCfg, {
      generatedAt: new Date(0),
      outputRoot: "/tmp/out",
      secrets: "redact",
    });
    expect(redactedArtifact.content).toContain('tag: "v1"');
    expect(redactedArtifact.content).toContain('host: "localhost"');
    expect(redactedArtifact.content).toContain('"[REDACTED]"');

    expect(() =>
      renderEnv(redactedCfg, {
        generatedAt: new Date(0),
        outputRoot: "/tmp/out",
        secrets: "include",
      }),
    ).toThrow(/ITEM_URL|SVC_URL|MODE_URL/);
  });

  test("makeEnv preserves missing secret markers and sibling defaults when a container schema itself uses .default()", () => {
    const DbSchema = type({
      url: type("string.url")
        .configure({ secret: true, sourceEnv: "DB_URL" })
        .default(secretEnvVar("DB_URL")),
      host: type("string").default("localhost"),
    });
    const EnvSchema = type({
      env: "string",
      db: DbSchema.default(
        () =>
          ({}) as unknown as {
            url: string;
            host: string;
          },
      ),
    });

    const env = makeEnv(EnvSchema, { env: "base" } as {
      env: string;
      db: { url: string; host: string };
    });
    const cfg = makeConfig(env, {
      file: "config.yaml",
      dirs: ["."],
      keys: [".env", ".db"],
    });

    const [redacted] = renderEnv(cfg, {
      generatedAt: new Date(0),
      outputRoot: "/tmp/out",
      secrets: "redact",
    });
    expect(redacted.content).toContain('host: "localhost"');
    expect(redacted.content).toContain('url: "[REDACTED]"');

    expect(() =>
      renderEnv(cfg, {
        generatedAt: new Date(0),
        outputRoot: "/tmp/out",
        secrets: "include",
      }),
    ).toThrow(/DB_URL/);
  });

  test("redacts DAG-shared object references across multiple branches and preserves recursive defaults/secrets at depth >= 3", () => {
    const DagScope = scope({
      Node: {
        name: "string",
        secret: secretEnv("TOK"),
        "left?": "Node",
        "right?": "Node",
      },
    });
    const SharedNodeSchema = DagScope.export().Node;
    const sharedObj = {
      name: "shared-node",
      secret: "DIRECT_SHARED_SECRET",
    };
    const dagEnv = makeEnv(SharedNodeSchema, {
      name: "root",
      secret: "ROOT_SEC",
      left: sharedObj,
      right: sharedObj,
    } as never);
    (dagEnv as { left: unknown; right: unknown }).left = sharedObj;
    (dagEnv as { left: unknown; right: unknown }).right = sharedObj;

    const dagCfg = makeConfig(dagEnv, {
      file: "dag.yaml",
      dirs: ["."],
      keys: [".left", ".right"],
    });
    const [dagRendered] = renderEnv(dagCfg, {
      generatedAt: new Date(0),
      outputRoot: "/tmp/out",
      secrets: "redact",
    });
    expect(dagRendered.content).not.toContain("DIRECT_SHARED_SECRET");
    expect(dagRendered.content.match(/\[REDACTED\]/g)?.length).toBe(2);

    const RecScope = scope({
      Node: {
        label: "string",
        port: type("number.integer").default(5432),
        otherSecret: secretEnv("OTHER_SEC"),
        secret: type("string >= 100")
          .configure({ secret: true, sourceEnv: "NODE_SECRET" })
          .default(secretEnvVar("NODE_SECRET")),
        "next?": "Node",
      },
    });
    const RecSchema = RecScope.export().Node;
    const recEnv = makeEnv(RecSchema, {
      label: "root",
      next: {
        label: "child",
        next: { label: "grandchild" },
      },
    } as never);
    const recCfg = makeConfig(recEnv, {
      file: "rec.yaml",
      dirs: ["."],
      keys: [".next"],
    });
    const [recRendered] = renderEnv(recCfg, {
      generatedAt: new Date(0),
      outputRoot: "/tmp/out",
      secrets: "redact",
    });
    expect(recRendered.content).toContain("port: 5432");
    expect(recRendered.content.match(/port: 5432/g)?.length).toBe(2);
    expect(
      recRendered.content.match(/otherSecret: "\[REDACTED\]"/g)?.length,
    ).toBe(2);
  });

  test("generateEnv rejects a non-existent outputRoot whose parent traverses a symlink", async () => {
    const parent = await mkdtemp(joinTmp("genenvs-outroot-anc-"));
    const outside = path.join(parent, "outside");
    const inside = path.join(parent, "inside");
    await mkdir(outside, { recursive: true });
    await mkdir(inside, { recursive: true });
    await symlink(outside, path.join(inside, "link"));

    await expect(
      generate(
        path.join(inside, "link", "sub"),
        createConfig("safe", { dirs: ["."] }),
      ),
    ).rejects.toThrow(/symbolic link/i);
    expect(
      await readFile(path.join(outside, "sub", "config.env"), "utf8").catch(
        () => null,
      ),
    ).toBeNull();
  });

  test("redactSecretValue and resolveSchemaSecretMetadata terminate safely on cyclic graphs", async () => {
    const cyclicObj: Record<string, unknown> = {
      secret: "x",
      miss: "\0__GENENVS_MISSING_SECRET__:MY_SECRET",
    };
    cyclicObj.self = cyclicObj;

    expect(() =>
      redactSecretValue(cyclicObj, [], [{ segments: ["secret"] }]),
    ).toThrow(/circular reference in secret value/i);

    const CyclicSchema = type({
      dyn: { "[/^API_/]": type("string").configure({ secret: true }) },
    });
    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr, { API_TOKEN: "tok" });
    const resolved = resolveSchemaSecretMetadata(CyclicSchema as never, {
      dyn: cyclicArr,
    });
    expect(resolved.secretPaths.some((p) => p.path === "dyn.API_TOKEN")).toBe(
      true,
    );
  });

  test("renderEnv enforces secret policies on morph.out inside index signatures", () => {
    const MorphSchema = type({
      morphOutSecret: {
        "[string]": type("string").pipe(
          (s) => s.trim(),
          type("string").configure({ secret: true }),
        ),
      },
    });
    const cfg = makeConfig(
      makeEnv(MorphSchema, {
        morphOutSecret: { a: "  LEAKED_MORPH_OUT  " },
      }),
      {
        file: "config.yaml",
        dirs: ["."],
        keys: [".morphOutSecret"],
      },
    );

    expect(() =>
      renderEnv(cfg, { generatedAt: new Date(0), outputRoot: "." }),
    ).toThrow(/secret/i);

    const redacted = renderEnv(cfg, {
      generatedAt: new Date(0),
      outputRoot: ".",
      secrets: "redact",
    });
    expect(redacted[0].content).not.toContain("LEAKED_MORPH_OUT");
    expect(redacted[0].content).toContain('a: "[REDACTED]"');
  });

  test("renderEnv preserves public sibling properties alongside direct nested index secrets", () => {
    const MatrixSchema = type({
      matrix: {
        "[string]": {
          publicName: type("string").default("PUB_DEFAULT"),
          "[string]": type("string").configure({ secret: true }),
        },
      },
    });
    const matrixEnv = makeEnv(MatrixSchema, {
      matrix: {
        row1: {
          publicName: "my-row",
          col1: "SECRET_VAL",
        },
      },
    });

    const redactedCfg = makeConfig(matrixEnv, {
      file: "config.yaml",
      dirs: ["."],
      keys: [".matrix"],
    });
    const redacted = renderEnv(redactedCfg, {
      generatedAt: new Date(0),
      outputRoot: ".",
      secrets: "redact",
    });
    expect(redacted[0].content).toContain('publicName: "my-row"');
    expect(redacted[0].content).not.toContain("SECRET_VAL");
    expect(redacted[0].content).toContain('col1: "[REDACTED]"');

    const publicOnlyCfg = makeConfig(matrixEnv, {
      file: "public.yaml",
      dirs: ["."],
      keys: [".matrix.row1.publicName"],
    });
    const publicOnly = renderEnv(publicOnlyCfg, {
      generatedAt: new Date(0),
      outputRoot: ".",
    });
    expect(publicOnly[0].content).toContain('publicName: "my-row"');
  });
});

function joinTmp(prefix: string): string {
  return path.join(tmpdir(), prefix);
}
