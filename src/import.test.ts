import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  inferFieldType,
  isLikelySecret,
  parseDotEnv,
  runImport,
} from "./import";

describe("parseDotEnv", () => {
  test("parses comments, export, quotes, multiline values, inline comments, and duplicate keys", () => {
    const parsed = parseDotEnv(`
# File header should not attach after blank line

# Database host
export DB_HOST=localhost # inline comment
# Server port
PORT=8080
QUOTED_DOUBLE="hello \\"world\\"\\nline2"
QUOTED_SINGLE='literal $VAR # keep'
MULTILINE="first line
second line"
ZIP_CODE="01234"
DB_HOST=db.internal
`);

    expect(parsed).toEqual([
      {
        key: "DB_HOST",
        value: "db.internal",
        description: "Database host",
      },
      {
        key: "PORT",
        value: "8080",
        description: "Server port",
      },
      {
        key: "QUOTED_DOUBLE",
        value: 'hello "world"\nline2',
      },
      {
        key: "QUOTED_SINGLE",
        value: "literal $VAR # keep",
      },
      {
        key: "MULTILINE",
        value: "first line\nsecond line",
      },
      {
        key: "ZIP_CODE",
        value: "01234",
      },
    ]);
  });

  test("strips UTF-8 BOM before parsing keys", () => {
    expect(parseDotEnv("\uFEFFDB_HOST=localhost\nPORT=5432\n")).toEqual([
      { key: "DB_HOST", value: "localhost" },
      { key: "PORT", value: "5432" },
    ]);
  });

  test("rejects malformed lines without echoing raw values", () => {
    expect(() => parseDotEnv("BAD_LINE_WITHOUT_EQUALS super-secret")).toThrow(
      "invalid .env syntax at line 1",
    );
    try {
      parseDotEnv("BAD_LINE_WITHOUT_EQUALS super-secret");
    } catch (error) {
      expect((error as Error).message).not.toContain("super-secret");
    }
    expect(() => parseDotEnv("__proto__=bad")).toThrow("unsafe or invalid");
  });
});

describe("isLikelySecret and inferFieldType", () => {
  test("detects secrets by key name and value pattern", () => {
    expect(isLikelySecret("API_KEY", ["abc"])).toBe(true);
    expect(isLikelySecret("DB_PASSWORD", ["pw"])).toBe(true);
    expect(isLikelySecret("DATABASE_URL", ["postgres://..."])).toBe(true);
    expect(isLikelySecret("PORT", ["8080"])).toBe(false);
    expect(
      isLikelySecret("MISC_VAR", [
        "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
      ]),
    ).toBe(true);
    expect(isLikelySecret("GH_CRED", ["ghp_1234567890abcdef"])).toBe(true);
    expect(isLikelySecret("STRIPE_CONF", ["sk_live_abcdef12345"])).toBe(true);
    expect(
      isLikelySecret("BROKER_ENDPOINT", [
        "amqp://user:supersecretpass@broker.internal:5672",
      ]),
    ).toBe(true);
    expect(
      isLikelySecret("SESSION_BLOB", [
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      ]),
    ).toBe(true);
    expect(isLikelySecret("PUBLIC_URL", ["https://api.example.com/v1"])).toBe(
      false,
    );
  });

  test("infers boolean, integer, number, and conservative strings", () => {
    expect(inferFieldType(["true", "FALSE"])).toBe("boolean");
    expect(inferFieldType(["0", "8080", "-5"])).toBe("integer");
    expect(inferFieldType(["8080", "1.5"])).toBe("number");
    expect(inferFieldType(["01234"])).toBe("string");
    expect(inferFieldType(["8080", ""])).toBe("string");
    expect(inferFieldType(["-0"])).toBe("string");
    expect(inferFieldType(["hello", "123"])).toBe("string");
  });
});

describe("runImport", () => {
  test("supports dry-run, rejects overwriting existing files, and rejects base or duplicate env names", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "genenvs-import-unit-"));
    const exampleFile = path.join(dir, ".env.example");
    await writeFile(
      exampleFile,
      [
        "# App host",
        "APP_HOST=localhost",
        "APP_PORT=3000",
        "DEBUG=true",
        "# Secret token",
        "API_TOKEN=super-plaintext-secret",
        "",
      ].join("\n"),
    );

    await runImport({
      inputs: [exampleFile],
      cwd: dir,
      dryRun: true,
      project: "api",
    });

    await expect(stat(path.join(dir, "base.env.ts"))).rejects.toThrow();
    await expect(stat(path.join(dir, "local.env.ts"))).rejects.toThrow();

    await runImport({
      inputs: [exampleFile],
      cwd: dir,
      dryRun: false,
      project: "api",
      packageImport: path.resolve(import.meta.dir, "index.ts"),
    });

    const baseContent = await readFile(path.join(dir, "base.env.ts"), "utf8");
    const localContent = await readFile(path.join(dir, "local.env.ts"), "utf8");
    expect(baseContent).not.toContain("super-plaintext-secret");
    expect(localContent).not.toContain("super-plaintext-secret");
    expect(baseContent).toContain(
      'API_TOKEN: secretEnv("API_TOKEN", "Secret token")',
    );
    expect(baseContent).toContain(
      'APP_HOST: type("string").describe("App host").default("localhost")',
    );
    expect(baseContent).toContain(
      'APP_PORT: type("number.integer").default(3000)',
    );
    expect(baseContent).toContain('DEBUG: type("boolean").default(true)');
    expect(localContent).toContain(
      "export const config = baseConfig.withEnv(localEnv);",
    );

    await expect(
      runImport({
        inputs: [exampleFile],
        cwd: dir,
        dryRun: false,
      }),
    ).rejects.toThrow(/already exists/);

    const baseNamedDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-import-bad-"),
    );
    await writeFile(path.join(baseNamedDir, ".env"), "A=1\n");
    await expect(
      runImport({
        inputs: ["base=.env"],
        cwd: baseNamedDir,
        dryRun: true,
      }),
    ).rejects.toThrow(/invalid imported environment name/);

    await expect(
      runImport({
        inputs: ["local=.env", "local=.env"],
        cwd: baseNamedDir,
        dryRun: true,
      }),
    ).rejects.toThrow(/duplicate imported environment name/);

    const pathEqDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-import-patheq-"),
    );
    await mkdir(path.join(pathEqDir, "dir=1"), { recursive: true });
    await writeFile(
      path.join(pathEqDir, "dir=1/.env.staging"),
      [
        "K1=a",
        "K2=b",
        "K3=c",
        "K4=d",
        "K5=e",
        "BROKER_ENDPOINT=redis://default:topsecret@cache.internal:6379",
        "",
      ].join("\n"),
    );

    await runImport({
      inputs: ["dir=1/.env.staging"],
      cwd: pathEqDir,
      dryRun: false,
      packageImport: path.resolve(import.meta.dir, "index.ts"),
    });

    const stagingBase = await readFile(
      path.join(pathEqDir, "base.env.ts"),
      "utf8",
    );
    const stagingEnv = await readFile(
      path.join(pathEqDir, "staging.env.ts"),
      "utf8",
    );
    expect(stagingBase).not.toContain("topsecret");
    expect(stagingEnv).not.toContain("topsecret");
    expect(stagingBase).toContain(
      'BROKER_ENDPOINT: secretEnv("BROKER_ENDPOINT")',
    );
    expect(stagingBase).toContain('keys: [\n    ".K1",');
  });

  test("extracts secrets to 0600 YAML, refuses overwrite, and rejects multiple inputs", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "genenvs-import-extract-"));
    const pemKey = [
      "-----BEGIN PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj",
      "-----END PRIVATE KEY-----",
    ].join("\n");
    const envFile = path.join(dir, ".env.prod");
    await writeFile(
      envFile,
      [
        "HOST=prod.internal",
        "API_TOKEN=secret-token-value",
        `SIGNING_KEY="${pemKey.replace(/\n/g, "\\n")}"`,
        "",
      ].join("\n"),
    );

    const secretOut = path.join(dir, "secrets.prod.yaml");

    await runImport({
      inputs: [`prod=${envFile}`],
      cwd: dir,
      dryRun: true,
      extractSecretsYaml: secretOut,
    });
    await expect(stat(secretOut)).rejects.toThrow();

    await runImport({
      inputs: [`prod=${envFile}`],
      cwd: dir,
      dryRun: false,
      extractSecretsYaml: secretOut,
      packageImport: path.resolve(import.meta.dir, "index.ts"),
    });

    expect((await stat(secretOut)).mode & 0o777).toBe(0o600);
    const parsedSecrets = Bun.YAML.parse(
      await readFile(secretOut, "utf8"),
    ) as Record<string, string>;
    expect(parsedSecrets).toEqual({
      API_TOKEN: "secret-token-value",
      SIGNING_KEY: pemKey,
    });

    const baseContent = await readFile(path.join(dir, "base.env.ts"), "utf8");
    const prodContent = await readFile(path.join(dir, "prod.env.ts"), "utf8");
    expect(baseContent).not.toContain("secret-token-value");
    expect(prodContent).not.toContain("secret-token-value");
    expect(baseContent).not.toContain("BEGIN PRIVATE KEY");

    const dir2 = await mkdtemp(
      path.join(tmpdir(), "genenvs-import-extract-exists-"),
    );
    await writeFile(path.join(dir2, ".env.prod"), "API_TOKEN=x\n");
    await writeFile(path.join(dir2, "existing.yaml"), "API_TOKEN: old\n");
    await expect(
      runImport({
        inputs: ["prod=.env.prod"],
        cwd: dir2,
        dryRun: false,
        extractSecretsYaml: "existing.yaml",
      }),
    ).rejects.toThrow(/already exists/);

    await expect(
      runImport({
        inputs: ["local=.env.prod", "prod=.env.prod"],
        cwd: dir2,
        dryRun: false,
        extractSecretsYaml: "out.yaml",
      }),
    ).rejects.toThrow(/requires a single imported environment/);

    await expect(
      runImport({
        inputs: ["prod=.env.prod"],
        cwd: dir2,
        dryRun: false,
        extractSecretsYaml: "base.env.ts",
      }),
    ).rejects.toThrow(/conflicts with a generated module/);
    await expect(stat(path.join(dir2, "base.env.ts"))).rejects.toThrow();

    await runImport({
      inputs: ["prod=.env.prod"],
      cwd: dir2,
      dryRun: false,
      extractSecretsYaml: "nested/secrets.prod.yaml",
      packageImport: path.resolve(import.meta.dir, "index.ts"),
    });
    const nestedSecretPath = path.join(dir2, "nested/secrets.prod.yaml");
    expect((await stat(nestedSecretPath)).mode & 0o777).toBe(0o600);
    expect(Bun.YAML.parse(await readFile(nestedSecretPath, "utf8"))).toEqual({
      API_TOKEN: "x",
    });
  });

  test("keeps oversized >53-bit integer IDs as strings without precision loss", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "genenvs-import-bigint-"));
    const envFile = path.join(dir, ".env.prod");
    await writeFile(envFile, "SNOWFLAKE_ID=9007199254740993\nPORT=8080\n");

    await runImport({
      inputs: [`prod=${envFile}`],
      cwd: dir,
      dryRun: false,
      packageImport: path.resolve(import.meta.dir, "index.ts"),
    });

    const baseContent = await readFile(path.join(dir, "base.env.ts"), "utf8");
    expect(baseContent).toContain('"9007199254740993"');
    expect(baseContent).not.toContain("9007199254740992");
    expect(baseContent).toContain('PORT: type("number.integer").default(8080)');
  });

  test("detects plural secret key names via isLikelySecret", () => {
    for (const pluralKey of [
      "SECRETS",
      "TOKENS",
      "PASSWORDS",
      "API_KEYS",
      "PRIVATE_KEYS",
      "ACCESS_KEYS",
      "CLIENT_SECRETS",
      "CERTIFICATES",
      "SSH_KEYS",
    ]) {
      expect(isLikelySecret(pluralKey, ["hunter2"])).toBe(true);
    }
    expect(isLikelySecret("PUBLIC_HOST", ["localhost"])).toBe(false);
  });
});
