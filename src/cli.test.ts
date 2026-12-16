import { beforeAll, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PACKAGE_DIR = path.resolve(import.meta.dir, "..");
const CLI_ENTRY = path.join(PACKAGE_DIR, "dist/index.js");

type CommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

async function run(
  command: string[],
  cwd = PACKAGE_DIR,
  env?: Record<string, string | undefined>,
  stdinInput?: string,
): Promise<CommandResult> {
  const subprocess = Bun.spawn(command, {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    stdin: stdinInput !== undefined ? Buffer.from(stdinInput) : undefined,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(subprocess.stdout).text(),
    new Response(subprocess.stderr).text(),
    subprocess.exited,
  ]);
  return { exitCode, stdout, stderr };
}

function runCli(
  args: string[],
  cwd = PACKAGE_DIR,
  env?: Record<string, string | undefined>,
  stdinInput?: string,
): Promise<CommandResult> {
  return run([process.execPath, CLI_ENTRY, ...args], cwd, env, stdinInput);
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function createProject(): Promise<string> {
  const projectDir = await mkdtemp(path.join(tmpdir(), "genenvs-cli-"));
  const packageUrl = pathToFileURL(CLI_ENTRY).href;
  const source = `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};

const Schema = type({
  settings: {
    name: "string",
    nested: { enabled: "boolean" },
  },
});

const env = makeEnv(Schema, {
  settings: { name: "example", nested: { enabled: true } },
});

export const config = makeConfig(
  env,
  {
    project: "api",
    file: "config.env",
    files: ["config.yaml", "config.toml", "config.js", "config.ts"],
    dirs: ["api"],
    keys: [".settings"],
  },
  {
    project: "web",
    file: "web.env",
    dirs: ["web"],
    keys: [".settings.name"],
  },
  {
    file: "default.env",
    dirs: ["default"],
    keys: [".settings.name"],
  },
);
`;
  await writeFile(path.join(projectDir, "dev.env.ts"), source);
  return projectDir;
}

async function createDeliveryProject(): Promise<string> {
  const projectDir = await mkdtemp(
    path.join(tmpdir(), "genenvs-delivery-cli-"),
  );
  const packageUrl = pathToFileURL(CLI_ENTRY).href;
  await writeFile(
    path.join(projectDir, "prod.env.ts"),
    `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  publicValue: "string",
  token: type("string").configure({ secret: true }),
});
export const config = makeConfig(
  makeEnv(Schema, { publicValue: "visible", token: "private-value" }),
  { project: "api", file: "config.env", dirs: ["api"], prefix: "APP", keys: [".publicValue", ".token"] },
  { project: "web", file: "config.env", dirs: ["web"], keys: [".publicValue"] },
);
`,
  );
  return projectDir;
}

beforeAll(async () => {
  const result = await run([
    process.execPath,
    "build",
    "src/index.ts",
    "--target=bun",
    "--outdir=./dist/",
    "--external",
    "arktype",
  ]);
  if (result.exitCode !== 0) {
    throw new Error(`Unable to build CLI:\n${result.stdout}\n${result.stderr}`);
  }
});

describe("built CLI", () => {
  test("check validates every environment without exposing or writing values", async () => {
    const projectDir = await createProject();

    const result = await runCli([
      "check",
      "--cwd",
      projectDir,
      "--project",
      "api",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("✓ dev");
    expect(result.stdout).not.toContain("example");
    expect(result.stderr).toBe("");
    expect(
      await Bun.file(path.join(projectDir, "api/config.env")).exists(),
    ).toBe(false);
  });

  test("check identifies an invalid environment without exposing its values", async () => {
    const projectDir = await createProject();
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "broken.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({ value: "string" });
export const config = makeConfig(makeEnv(Schema, { value: "private-value" }), {
  file: "invalid.ext",
  dirs: ["."],
  keys: [".value"],
});
`,
    );

    const result = await runCli(["check", "--cwd", projectDir]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("broken: unknown extension .ext");
    expect(result.stdout).not.toContain("private-value");
    expect(result.stderr).not.toContain("private-value");
    expect(await Bun.file(path.join(projectDir, "invalid.ext")).exists()).toBe(
      false,
    );
  });

  test("check does not echo errors thrown while loading an environment", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-check-load-"),
    );
    await writeFile(
      path.join(projectDir, "broken.env.ts"),
      'throw new Error("private-value");',
    );

    const result = await runCli(["check", "--cwd", projectDir]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(
      "broken: environment module could not be loaded (run 'bun broken.env.ts' in your env directory to inspect the full error)",
    );
    expect(result.stdout).not.toContain("private-value");
    expect(result.stderr).not.toContain("private-value");
  });

  test("secret fields are redacted in previews and require plaintext opt-in", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-secret-cli-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  publicValue: "string",
  token: type("string").configure({ secret: true }),
});
export const config = makeConfig(
  makeEnv(Schema, { publicValue: "visible", token: "private-value" }),
  { file: "config.env", dirs: ["."], keys: [".publicValue", ".token"] },
);
`,
    );

    const checked = await runCli(["check", "--cwd", projectDir]);
    expect(checked.exitCode).toBe(0);
    expect(checked.stdout).not.toContain("private-value");
    expect(checked.stderr).not.toContain("private-value");

    const preview = await runCli([
      "generate",
      "prod",
      "--cwd",
      projectDir,
      "--dry-run",
      "--no-env-comments",
    ]);
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toContain('TOKEN="[REDACTED]"');
    expect(preview.stdout).not.toContain("private-value");

    const blocked = await runCli([
      "generate",
      "prod",
      "--cwd",
      projectDir,
      "--no-env-comments",
    ]);
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stderr).toContain("secret field <token>");
    expect(await Bun.file(path.join(projectDir, "config.env")).exists()).toBe(
      false,
    );

    const allowed = await runCli([
      "generate",
      "prod",
      "--cwd",
      projectDir,
      "--allow-plaintext-secrets",
      "--no-env-comments",
    ]);
    expect(allowed.exitCode).toBe(0);
    expect(await readFile(path.join(projectDir, "config.env"), "utf8")).toBe(
      'PUBLICVALUE="visible"\nTOKEN="private-value"\n',
    );
  }, 15_000);

  test("manifest emits deterministic redacted artifacts without writing files", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-manifest-cli-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  publicValue: "string",
  token: type("string").configure({ secret: true }),
});
export const config = makeConfig(
  makeEnv(Schema, { publicValue: "visible", token: "private-value" }),
  { project: "api", file: "config.env", dirs: ["api"], keys: [".publicValue", ".token"] },
  { project: "web", file: "config.yaml", dirs: ["web"], keys: [".publicValue"] },
);
`,
    );

    const args = ["manifest", "prod", "--cwd", projectDir, "--project", "api"];
    const first = await runCli(args);
    const second = await runCli(args);

    expect(first.exitCode).toBe(0);
    expect(first.stderr).toBe("");
    expect(first.stdout).toBe(second.stdout);
    expect(JSON.parse(first.stdout)).toEqual({
      schemaVersion: 1,
      environment: "prod",
      artifacts: [
        {
          project: "api",
          path: "api/config.env",
          format: "env",
          content: 'PUBLICVALUE="visible"\nTOKEN="[REDACTED]"\n',
        },
      ],
    });
    expect(first.stdout).not.toContain("private-value");
    expect(
      await Bun.file(path.join(projectDir, "api/config.env")).exists(),
    ).toBe(false);
    expect(
      await Bun.file(path.join(projectDir, "web/config.yaml")).exists(),
    ).toBe(false);
  });

  test("kubernetes emits ConfigMap and Secret YAML without writing files", async () => {
    const projectDir = await createDeliveryProject();

    const blocked = await runCli([
      "kubernetes",
      "prod",
      "--cwd",
      projectDir,
      "--project",
      "api",
    ]);
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stderr).toContain("secret field <token>");
    expect(blocked.stdout).not.toContain("private-value");
    expect(blocked.stderr).not.toContain("private-value");

    const result = await runCli([
      "kubernetes",
      "prod",
      "--cwd",
      projectDir,
      "--project",
      "api",
      "--allow-plaintext-secrets",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain('kind: "ConfigMap"');
    expect(result.stdout).toContain('name: "genenvs-api-prod"');
    expect(result.stdout).toContain('APP_PUBLICVALUE: "visible"');
    expect(result.stdout).toContain('kind: "Secret"');
    expect(result.stdout).toContain('name: "genenvs-api-prod-secrets"');
    expect(result.stdout).toContain('APP_TOKEN: "private-value"');
    expect(result.stdout).not.toContain("web");
    expect(result.stdout).toContain("\n---\n");
    expect(
      await Bun.file(path.join(projectDir, "api/config.env")).exists(),
    ).toBe(false);
  });

  test("exec injects selected variables without writing files", async () => {
    const projectDir = await createDeliveryProject();
    const script =
      "console.log(JSON.stringify({ publicValue: process.env.APP_PUBLICVALUE, token: process.env.APP_TOKEN }))";

    const blocked = await runCli([
      "exec",
      "prod",
      "--cwd",
      projectDir,
      "--project",
      "api",
      "--",
      process.execPath,
      "-e",
      script,
    ]);
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stderr).toContain("secret field <token>");
    expect(blocked.stdout).not.toContain("private-value");

    const result = await runCli([
      "exec",
      "prod",
      "--cwd",
      projectDir,
      "--project",
      "api",
      "--allow-plaintext-secrets",
      "--",
      process.execPath,
      "-e",
      script,
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({
      publicValue: "visible",
      token: "private-value",
    });
    expect(
      await Bun.file(path.join(projectDir, "api/config.env")).exists(),
    ).toBe(false);

    const failed = await runCli([
      "exec",
      "prod",
      "--cwd",
      projectDir,
      "--project",
      "web",
      "--",
      process.execPath,
      "-e",
      "process.exit(7)",
    ]);
    expect(failed.exitCode).toBe(7);
  });

  test("diff compares selected artifacts without exposing secrets", async () => {
    const projectDir = await mkdtemp(path.join(tmpdir(), "genenvs-diff-cli-"));
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "base.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
export const Schema = type({
  mode: "string",
  token: type("string").configure({ secret: true }),
});
export const baseEnv = makeEnv(Schema, { mode: "base", token: "base-secret" });
export const config = makeConfig(
  baseEnv,
  { project: "api", file: "config.env", dirs: ["api"], keys: [".mode", ".token"] },
  { project: "web", file: "web.env", dirs: ["web"], keys: [".mode"] },
);
`,
    );
    for (const [name, secret] of [
      ["local", "local-secret"],
      ["prod", "prod-secret"],
    ]) {
      await writeFile(
        path.join(projectDir, `${name}.env.ts`),
        `
import { makeEnv } from ${JSON.stringify(packageUrl)};
import { Schema, baseEnv, config } from "./base.env.ts";
config.setEnv(makeEnv(Schema, baseEnv, { mode: ${JSON.stringify(name)}, token: ${JSON.stringify(secret)} }));
export { config };
`,
      );
    }

    const result = await runCli([
      "diff",
      "local",
      "prod",
      "--cwd",
      projectDir,
      "--project",
      "api",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("--- local:api/config.env");
    expect(result.stdout).toContain("+++ prod:api/config.env");
    expect(result.stdout).toContain('-MODE="local"');
    expect(result.stdout).toContain('+MODE="prod"');
    expect(result.stdout).toContain('TOKEN="[REDACTED]"');
    expect(result.stdout).not.toContain("local-secret");
    expect(result.stdout).not.toContain("prod-secret");
    expect(result.stdout).not.toContain("web.env");
    expect(
      await Bun.file(path.join(projectDir, "api/config.env")).exists(),
    ).toBe(false);

    const identical = await runCli([
      "diff",
      "local",
      "local",
      "--cwd",
      projectDir,
      "--project",
      "api",
    ]);
    expect(identical.exitCode).toBe(0);
    expect(identical.stdout).not.toContain("---");
    expect(identical.stdout).not.toContain("local-secret");
  });

  test("help, list, and initialization work", async () => {
    const help = await runCli(["help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("genenvs [command]");
    expect(help.stdout).toContain("check");

    const projectDir = await createProject();
    const list = await runCli(["list", "--cwd", projectDir]);
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain("api:");
    expect(list.stdout).toContain("web:");
    expect(list.stdout).toContain("default:");

    const initRoot = await mkdtemp(path.join(tmpdir(), "genenvs-init-"));
    const init = await runCli(
      ["init", "--cwd", path.basename(initRoot)],
      tmpdir(),
    );
    expect(init.exitCode).toBe(0);
    for (const file of [
      "base.env.ts",
      "local.env.ts",
      "prod.env.ts",
      "README.md",
    ]) {
      expect(await Bun.file(path.join(initRoot, "envs", file)).exists()).toBe(
        true,
      );
    }
  });

  test("dry-run and real project-filtered generation cover every format", async () => {
    const projectDir = await createProject();
    const commonArgs = [
      "generate",
      "dev",
      "--cwd",
      projectDir,
      "--project",
      "api",
      "--no-env-comments",
    ];

    const dryRun = await runCli([...commonArgs, "--dry-run"]);
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.stdout).toContain('SETTINGS_NAME="example"');
    expect(
      await Bun.file(path.join(projectDir, "api/config.env")).exists(),
    ).toBe(false);

    const generated = await runCli(commonArgs);
    expect(generated.exitCode).toBe(0);
    expect(await Bun.file(path.join(projectDir, "web/web.env")).exists()).toBe(
      false,
    );
    expect(
      await Bun.file(path.join(projectDir, "default/default.env")).exists(),
    ).toBe(false);

    const envFile = path.join(projectDir, "api/config.env");
    const envResult = await run([
      process.execPath,
      `--env-file=${envFile}`,
      "-e",
      "process.stdout.write(JSON.stringify({name: process.env.SETTINGS_NAME, enabled: process.env.SETTINGS_NESTED_ENABLED}))",
    ]);
    expect(JSON.parse(envResult.stdout)).toEqual({
      name: "example",
      enabled: "true",
    });

    const yaml = Bun.YAML.parse(
      await readFile(path.join(projectDir, "api/config.yaml"), "utf8"),
    ) as Record<string, unknown>;
    const toml = Bun.TOML.parse(
      await readFile(path.join(projectDir, "api/config.toml"), "utf8"),
    ) as Record<string, unknown>;
    expect(yaml).toEqual({
      settings: { name: "example", nested: { enabled: true } },
    });
    expect(toml).toEqual(yaml);

    for (const extension of ["js", "ts"]) {
      const file = path.join(projectDir, `api/config.${extension}`);
      const generatedModule = await import(
        `${pathToFileURL(file).href}?test=${crypto.randomUUID()}`
      );
      expect(generatedModule.default).toEqual(yaml);
    }
  });

  test("comma-separated projects, rebase, and flat stay in their roots", async () => {
    const projectDir = await createProject();
    const rebaseDir = path.join(projectDir, "rebased");
    const rebased = await runCli([
      "generate",
      "dev",
      "--cwd",
      projectDir,
      "--project",
      "api,web",
      "--rebase",
      rebaseDir,
      "--no-env-comments",
    ]);
    expect(rebased.exitCode).toBe(0);
    expect(
      await Bun.file(path.join(rebaseDir, ".envs/api/config.yaml")).exists(),
    ).toBe(true);
    expect(
      await Bun.file(path.join(rebaseDir, ".envs/web/web.env")).exists(),
    ).toBe(true);

    const flatDir = path.join(projectDir, "flat");
    const flattened = await runCli([
      "generate",
      "dev",
      "--cwd",
      projectDir,
      "--project",
      "api,web",
      "--rebase",
      flatDir,
      "--flat",
      "--no-env-comments",
    ]);
    expect(flattened.exitCode).toBe(0);
    for (const file of [
      "config.env",
      "config.yaml",
      "config.toml",
      "config.js",
      "config.ts",
      "web.env",
    ]) {
      expect(await Bun.file(path.join(flatDir, file)).exists()).toBe(true);
    }
    expect(await Bun.file(path.join(flatDir, "api/config.env")).exists()).toBe(
      false,
    );

    const defaultDir = path.join(projectDir, "default-project");
    const defaultProject = await runCli([
      "generate",
      "dev",
      "--cwd",
      projectDir,
      "--project",
      "default",
      "--rebase",
      defaultDir,
      "--no-env-comments",
    ]);
    expect(defaultProject.exitCode).toBe(0);
    expect(
      await Bun.file(
        path.join(defaultDir, ".envs/default/default.env"),
      ).exists(),
    ).toBe(true);
  });

  test("failures are actionable and leave no partial output", async () => {
    const projectDir = await createProject();
    const missingRoot = path.join(projectDir, "missing-output");
    const missing = await runCli([
      "generate",
      "dev",
      "--cwd",
      projectDir,
      "--project",
      "missing",
      "--rebase",
      missingRoot,
    ]);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain("Projects not found: missing");
    expect(await pathExists(missingRoot)).toBe(false);

    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "broken.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({ value: "string" });
const env = makeEnv(Schema, { value: "safe" });
export const config = makeConfig(
  env,
  { file: "valid.env", dirs: ["."], keys: [".value"] },
  { file: "invalid.ext", dirs: ["."], keys: [".value"] },
);
`,
    );
    const brokenRoot = path.join(projectDir, "broken-output");
    const broken = await runCli([
      "generate",
      "broken",
      "--cwd",
      projectDir,
      "--rebase",
      brokenRoot,
    ]);
    expect(broken.exitCode).not.toBe(0);
    expect(broken.stderr).toContain("unknown extension .ext");
    expect(await pathExists(brokenRoot)).toBe(false);
  });

  test("environment names cannot load modules outside --cwd", async () => {
    const parentDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-module-root-"),
    );
    const projectDir = path.join(parentDir, "project");
    await mkdir(projectDir);
    await Bun.write(
      path.join(parentDir, "outside.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(pathToFileURL(CLI_ENTRY).href)};
const Schema = type({ value: "string" });
export const config = makeConfig(makeEnv(Schema, { value: "outside" }), {
  file: "escaped.env",
  dirs: ["."],
  keys: [".value"],
});
`,
    );
    await Bun.write(path.join(projectDir, ".keep"), "");

    const result = await runCli(
      ["generate", "../outside", "--cwd", projectDir, "--no-env-comments"],
      parentDir,
    );

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("invalid environment name");
    expect(await pathExists(path.join(projectDir, "escaped.env"))).toBe(false);
  });

  test("repeated API generation keeps each selected environment stable", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-module-cache-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "base.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
export const Schema = type({ value: "string" });
export const baseEnv = makeEnv(Schema, { value: "base" });
export const config = makeConfig(baseEnv, {
  file: "value.env",
  dirs: ["."],
  keys: [".value"],
});
`,
    );
    for (const name of ["local", "prod"]) {
      await writeFile(
        path.join(projectDir, `${name}.env.ts`),
        `
import { makeEnv } from ${JSON.stringify(packageUrl)};
import { Schema, baseEnv, config } from "./base.env.ts";
config.setEnv(makeEnv(Schema, baseEnv, { value: ${JSON.stringify(name)} }));
export { config };
`,
      );
    }
    const runner = path.join(projectDir, "runner.ts");
    await writeFile(
      runner,
      `
import path from "node:path";
import { generateEnvByName } from ${JSON.stringify(packageUrl)};
process.chdir(${JSON.stringify(projectDir)});
for (const [index, name] of ["local", "prod", "local"].entries()) {
  await generateEnvByName(false, name, path.join(process.cwd(), String(index)), true);
}
`,
    );

    const result = await run([process.execPath, runner], projectDir);
    expect(result.exitCode).toBe(0);
    expect(await readFile(path.join(projectDir, "0/value.env"), "utf8")).toBe(
      'VALUE="local"\n',
    );
    expect(await readFile(path.join(projectDir, "1/value.env"), "utf8")).toBe(
      'VALUE="prod"\n',
    );
    expect(await readFile(path.join(projectDir, "2/value.env"), "utf8")).toBe(
      'VALUE="local"\n',
    );
  });

  test("init dry-run reports without creating files", async () => {
    const initRoot = await mkdtemp(path.join(tmpdir(), "genenvs-init-dry-"));

    const result = await runCli(["init", "--cwd", initRoot, "--dry-run"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Would create");
    for (const file of [
      "base.env.ts",
      "local.env.ts",
      "prod.env.ts",
      "README.md",
    ]) {
      expect(result.stdout).toContain(file);
    }
    expect(await pathExists(path.join(initRoot, "envs"))).toBe(false);
  });

  test("init preserves every existing destination", async () => {
    const initRoot = await mkdtemp(
      path.join(tmpdir(), "genenvs-init-existing-"),
    );
    const examplesDir = path.join(initRoot, "envs");
    await mkdir(examplesDir);
    const readme = path.join(examplesDir, "README.md");
    await writeFile(readme, "user documentation");

    const result = await runCli(["init", "--cwd", initRoot]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("already exists");
    expect(await readFile(readme, "utf8")).toBe("user documentation");
    expect(await pathExists(path.join(examplesDir, "base.env.ts"))).toBe(false);
  });

  test("list preserves project names that match object prototype keys", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-project-name-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "dev.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({ value: "string" });
export const config = makeConfig(makeEnv(Schema, { value: "safe" }), {
  project: "__proto__",
  file: "config.env",
  dirs: ["."],
  keys: [".value"],
});
`,
    );

    const result = await runCli(["list", "--cwd", projectDir]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("__proto__:");
  });

  test("init rejects a symlinked examples directory", async () => {
    const initRoot = await mkdtemp(path.join(tmpdir(), "genenvs-init-link-"));
    const outsideRoot = await mkdtemp(
      path.join(tmpdir(), "genenvs-init-link-outside-"),
    );
    await symlink(outsideRoot, path.join(initRoot, "envs"));

    const result = await runCli(["init", "--cwd", initRoot]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("symbolic link");
    expect(await pathExists(path.join(outsideRoot, "base.env.ts"))).toBe(false);
  });

  test("check succeeds with unset secretEnv and generate/manifest enforce plaintext opt-in", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-secretenv-cli-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    const envVarName = "GENENVS_CLI_TEST_SECRET";
    await writeFile(
      path.join(projectDir, "stage.env.ts"),
      `
import { makeConfig, makeEnv, secretEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: "string",
  token: secretEnv(${JSON.stringify(envVarName)}),
});
export const config = makeConfig(
  makeEnv(Schema, { host: "stage.internal" }),
  { project: "api", file: "config.env", dirs: ["api"], keys: [".host", ".token"] },
);
`,
    );

    const checked = await runCli(["check", "--cwd", projectDir], PACKAGE_DIR, {
      [envVarName]: undefined,
    });
    expect(checked.exitCode).toBe(0);
    expect(checked.stdout).toContain("✓ stage");

    const redactedManifest = await runCli(
      ["manifest", "stage", "--cwd", projectDir],
      PACKAGE_DIR,
      { [envVarName]: "cli-super-secret" },
    );
    expect(redactedManifest.exitCode).toBe(0);
    expect(JSON.parse(redactedManifest.stdout).artifacts[0].content).toBe(
      'HOST="stage.internal"\nTOKEN="[REDACTED]"\n',
    );
    expect(redactedManifest.stdout).not.toContain("cli-super-secret");

    const missingSecretGenerate = await runCli(
      [
        "generate",
        "stage",
        "--cwd",
        projectDir,
        "--allow-plaintext-secrets",
        "--no-env-comments",
      ],
      PACKAGE_DIR,
      { [envVarName]: undefined },
    );
    expect(missingSecretGenerate.exitCode).not.toBe(0);
    expect(missingSecretGenerate.stderr).toContain(
      `required secret environment variable <${envVarName}>`,
    );
    expect(await pathExists(path.join(projectDir, "api/config.env"))).toBe(
      false,
    );

    const plainManifest = await runCli(
      ["manifest", "stage", "--cwd", projectDir, "--allow-plaintext-secrets"],
      PACKAGE_DIR,
      { [envVarName]: "cli-super-secret" },
    );
    expect(plainManifest.exitCode).toBe(0);
    expect(JSON.parse(plainManifest.stdout).artifacts[0].content).toBe(
      'HOST="stage.internal"\nTOKEN="cli-super-secret"\n',
    );
  });

  test("diff emits unified hunk headers and omits distant unchanged lines", async () => {
    const projectDir = await mkdtemp(path.join(tmpdir(), "genenvs-hunk-diff-"));
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "base.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
export const Schema = type({
  a01: "string", a02: "string", a03: "string", a04: "string", a05: "string",
  a06: "string", a07: "string", a08: "string", a09: "string", a10: "string",
  secret: type("string").configure({ secret: true }),
});
export const baseEnv = makeEnv(Schema, {
  a01: "1", a02: "2", a03: "3", a04: "4", a05: "5",
  a06: "6", a07: "7", a08: "8", a09: "9", a10: "10",
  secret: "left-secret",
});
export const config = makeConfig(baseEnv, {
  project: "api",
  file: "config.env",
  dirs: ["api"],
  keys: [".a01", ".a02", ".a03", ".a04", ".a05", ".a06", ".a07", ".a08", ".a09", ".a10", ".secret"],
});
`,
    );
    for (const [name, a09, secret] of [
      ["stage", "9-stage", "stage-secret"],
      ["prod", "9-prod", "prod-secret"],
    ]) {
      await writeFile(
        path.join(projectDir, `${name}.env.ts`),
        `
import { makeEnv } from ${JSON.stringify(packageUrl)};
import { Schema, baseEnv, config } from "./base.env.ts";
config.setEnv(makeEnv(Schema, baseEnv, { a09: ${JSON.stringify(a09)}, secret: ${JSON.stringify(secret)} }));
export { config };
`,
      );
    }

    const result = await runCli(["diff", "stage", "prod", "--cwd", projectDir]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("@@ -");
    expect(result.stdout).toContain('-A09="9-stage"');
    expect(result.stdout).toContain('+A09="9-prod"');
    expect(result.stdout).not.toContain('A01="1"');
    expect(result.stdout).not.toContain("stage-secret");
    expect(result.stdout).not.toContain("prod-secret");
  });

  test("list does not echo errors thrown while loading an environment", async () => {
    const projectDir = await mkdtemp(path.join(tmpdir(), "genenvs-list-err-"));
    await writeFile(
      path.join(projectDir, "broken.env.ts"),
      'throw new Error("top-secret-list-value");\n',
    );

    const result = await runCli(["list", "--cwd", projectDir]);

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(
      "broken: environment module could not be loaded (run 'bun broken.env.ts' in your env directory to inspect the full error)",
    );
    expect(result.stdout).not.toContain("top-secret-list-value");
    expect(result.stderr).not.toContain("top-secret-list-value");
  });

  test("kubernetes --only configmap works with unset secretEnv and without --allow-plaintext-secrets", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-k8s-configmap-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    const envKey = "GENENVS_TEST_K8S_UNSET_SECRET";
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, secretEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  publicValue: "string",
  token: secretEnv(${JSON.stringify(envKey)}),
});
export const config = makeConfig(
  makeEnv(Schema, { publicValue: "visible" }),
  { project: "api", file: "config.env", dirs: ["api"], prefix: "APP", keys: [".publicValue", ".token"] },
);
`,
    );

    const result = await runCli(
      [
        "kubernetes",
        "prod",
        "--cwd",
        projectDir,
        "--project",
        "api",
        "--only",
        "configmap",
        "--namespace",
        "prod-apps",
      ],
      PACKAGE_DIR,
      { [envKey]: undefined },
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain('kind: "ConfigMap"');
    expect(result.stdout).toContain('name: "genenvs-api-prod"');
    expect(result.stdout).toContain('namespace: "prod-apps"');
    expect(result.stdout).toContain('APP_PUBLICVALUE: "visible"');
    expect(result.stdout).not.toContain('kind: "Secret"');
    expect(result.stdout).not.toContain("APP_TOKEN");
    expect(result.stdout).not.toContain("[REDACTED]");
  });

  test("kubernetes --only secret and validation flags behave cleanly", async () => {
    const projectDir = await createDeliveryProject();

    const blocked = await runCli([
      "kubernetes",
      "prod",
      "--cwd",
      projectDir,
      "--project",
      "api",
      "--only",
      "secret",
    ]);
    expect(blocked.exitCode).not.toBe(0);
    expect(blocked.stderr).toContain("secret field <token>");
    expect(blocked.stdout).not.toContain("private-value");

    const secretOnly = await runCli([
      "kubernetes",
      "prod",
      "--cwd",
      projectDir,
      "--project",
      "api",
      "--only",
      "secret",
      "--namespace",
      "prod",
      "--allow-plaintext-secrets",
    ]);
    expect(secretOnly.exitCode).toBe(0);
    expect(secretOnly.stdout).toContain('kind: "Secret"');
    expect(secretOnly.stdout).toContain('name: "genenvs-api-prod-secrets"');
    expect(secretOnly.stdout).toContain('namespace: "prod"');
    expect(secretOnly.stdout).toContain('APP_TOKEN: "private-value"');
    expect(secretOnly.stdout).not.toContain('kind: "ConfigMap"');
    expect(secretOnly.stdout).not.toContain("APP_PUBLICVALUE");

    const emptySecret = await runCli([
      "kubernetes",
      "prod",
      "--cwd",
      projectDir,
      "--project",
      "web",
      "--only",
      "secret",
      "--allow-plaintext-secrets",
    ]);
    expect(emptySecret.exitCode).not.toBe(0);
    expect(emptySecret.stderr).toContain(
      "do not define any Kubernetes Secret resources",
    );

    const invalidOnly = await runCli([
      "kubernetes",
      "prod",
      "--cwd",
      projectDir,
      "--only",
      "bogus",
    ]);
    expect(invalidOnly.exitCode).not.toBe(0);
    expect(invalidOnly.stderr).toContain("--only must be one of");

    const invalidNamespace = await runCli([
      "kubernetes",
      "prod",
      "--cwd",
      projectDir,
      "--namespace",
      "Invalid_Namespace",
    ]);
    expect(invalidNamespace.exitCode).not.toBe(0);
    expect(invalidNamespace.stderr).toContain("invalid Kubernetes namespace");

    const wrongCommand = await runCli([
      "generate",
      "prod",
      "--cwd",
      projectDir,
      "--only",
      "configmap",
    ]);
    expect(wrongCommand.exitCode).not.toBe(0);
    expect(wrongCommand.stderr).toContain(
      "--only and --namespace can only be used with kubernetes",
    );
  });

  test("supports --help, inline --flag=value options, repeatable --project, and rejects unknown flags", async () => {
    const projectDir = await createDeliveryProject();

    for (const helpFlag of ["--help", "-h"]) {
      const help = await runCli([helpFlag]);
      expect(help.exitCode).toBe(0);
      expect(help.stdout).toContain("genenvs [command] [options] [arguments]");
    }

    const inlineK8s = await runCli([
      "kubernetes",
      "prod",
      `--cwd=${projectDir}`,
      "--project=api",
      "--only=configmap",
      "--namespace=prod-apps",
    ]);
    expect(inlineK8s.exitCode).toBe(0);
    expect(inlineK8s.stdout).toContain('kind: "ConfigMap"');
    expect(inlineK8s.stdout).toContain('name: "genenvs-api-prod"');
    expect(inlineK8s.stdout).toContain('namespace: "prod-apps"');
    expect(inlineK8s.stdout).not.toContain('kind: "Secret"');

    const repeatedProjects = await runCli([
      "kubernetes",
      "prod",
      `--cwd=${projectDir}`,
      "--project",
      "api",
      "--project",
      "web",
      "--only=configmap",
    ]);
    expect(repeatedProjects.exitCode).toBe(0);
    expect(repeatedProjects.stdout).toContain('name: "genenvs-api-prod"');
    expect(repeatedProjects.stdout).toContain('name: "genenvs-web-prod"');

    const unknownFlag = await runCli([
      "kubernetes",
      "prod",
      `--cwd=${projectDir}`,
      "--namesapce=prod",
    ]);
    expect(unknownFlag.exitCode).not.toBe(0);
    expect(unknownFlag.stderr).toContain("Unknown option: --namesapce=prod");
  });

  test("diff --disk compares rendered output against files on disk", async () => {
    const projectDir = await createDeliveryProject();

    const missing = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      projectDir,
    ]);
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout).toContain("--- /dev/null");
    expect(missing.stdout).toContain("+++ prod:api/config.env");

    const generated = await runCli([
      "generate",
      "prod",
      "--cwd",
      projectDir,
      "--allow-plaintext-secrets",
    ]);
    expect(generated.exitCode).toBe(0);

    // Replace the real secret on disk with [REDACTED] (since diff --disk renders redacted secrets)
    // and check drift vs clean match on a non-secret project or redacted disk file.
    const cleanProjectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-disk-diff-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(cleanProjectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: type("string").describe("API host"),
  port: "number.integer",
});
export const config = makeConfig(
  makeEnv(Schema, { host: "api.internal", port: 8443 }),
  { file: "config.env", dirs: ["api"], keys: [".host", ".port"] },
);
`,
    );

    const genClean = await runCli([
      "generate",
      "prod",
      "--cwd",
      cleanProjectDir,
    ]);
    expect(genClean.exitCode).toBe(0);

    const inSync = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      cleanProjectDir,
    ]);
    expect(inSync.exitCode).toBe(0);
    expect(inSync.stdout).toBe("");

    await writeFile(
      path.join(cleanProjectDir, "api/config.env"),
      'HOST="drifted.internal"\nPORT=8443\n',
    );
    const drifted = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      cleanProjectDir,
    ]);
    expect(drifted.exitCode).toBe(1);
    expect(drifted.stdout).toContain("--- disk:api/config.env");
    expect(drifted.stdout).toContain("+++ prod:api/config.env");
    expect(drifted.stdout).toContain('-HOST="drifted.internal"');
    expect(drifted.stdout).toContain('+HOST="api.internal"');

    const invalidDisk = await runCli([
      "check",
      "--disk",
      "--cwd",
      cleanProjectDir,
    ]);
    expect(invalidDisk.exitCode).not.toBe(0);
    expect(invalidDisk.stderr).toContain("--disk can only be used with diff");
  });

  test("docs prints Markdown table and .env.example with redacted secrets and descriptions", async () => {
    const projectDir = await mkdtemp(path.join(tmpdir(), "genenvs-docs-"));
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, secretEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: type("string").describe("API hostname | public"),
  port: "number.integer",
  token: secretEnv("API_TOKEN", "Upstream bearer token"),
});
export const config = makeConfig(
  makeEnv(Schema, { host: "api.example.com", port: 443 }),
  { project: "api", file: ".env", dirs: ["api"], keys: [".host", ".port", ".token"] },
);
`,
    );

    const mdResult = await runCli(["docs", "prod", "--cwd", projectDir]);
    expect(mdResult.exitCode).toBe(0);
    expect(mdResult.stdout).toContain(
      "| Project | Variable | Default / Example | Secret | Source Env | Description |",
    );
    expect(mdResult.stdout).toContain(
      "| api | `HOST` | api.example.com | no |  | API hostname \\| public |",
    );
    expect(mdResult.stdout).toContain(
      "| api | `TOKEN` | [REDACTED] | yes | API_TOKEN | Upstream bearer token |",
    );

    const exampleResult = await runCli([
      "docs",
      "prod",
      "--cwd",
      projectDir,
      "--format",
      "env-example",
    ]);
    expect(exampleResult.exitCode).toBe(0);
    expect(exampleResult.stdout).toContain(
      "# API hostname | public\nHOST=api.example.com",
    );
    expect(exampleResult.stdout).toContain("PORT=443");
    expect(exampleResult.stdout).toContain(
      "# Upstream bearer token\n# Secret (source: API_TOKEN)\nTOKEN=",
    );

    const invalidFormat = await runCli([
      "docs",
      "prod",
      "--cwd",
      projectDir,
      "--format",
      "xml",
    ]);
    expect(invalidFormat.exitCode).not.toBe(0);
    expect(invalidFormat.stderr).toContain("--format must be one of");

    const wrongCommand = await runCli([
      "check",
      "--cwd",
      projectDir,
      "--format=md",
    ]);
    expect(wrongCommand.exitCode).not.toBe(0);
    expect(wrongCommand.stderr).toContain(
      "--format can only be used with docs",
    );
  });

  test("diff --disk redacts plaintext secrets in .env files and refuses secret-bearing non-env files", async () => {
    const projectDir = await createDeliveryProject();

    const generated = await runCli([
      "generate",
      "prod",
      "--cwd",
      projectDir,
      "--allow-plaintext-secrets",
    ]);
    expect(generated.exitCode).toBe(0);

    const secretMatch = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      projectDir,
    ]);
    expect(secretMatch.exitCode).toBe(0);
    expect(secretMatch.stdout).toBe("");

    await writeFile(
      path.join(projectDir, "api/config.env"),
      'APP_PUBLICVALUE="drifted"\nAPP_TOKEN="private-value"\n',
    );
    const secretDrifted = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      projectDir,
    ]);
    expect(secretDrifted.exitCode).toBe(1);
    expect(secretDrifted.stdout).toContain('-APP_PUBLICVALUE="drifted"');
    expect(secretDrifted.stdout).toContain('+APP_PUBLICVALUE="visible"');
    expect(secretDrifted.stdout).not.toContain("private-value");

    const yamlProjectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-disk-yaml-secret-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(yamlProjectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  token: type("string").configure({ secret: true }),
});
export const config = makeConfig(
  makeEnv(Schema, { token: "super-yaml-secret" }),
  { file: "config.yaml", dirs: ["."], keys: [".token"] },
);
`,
    );
    await writeFile(
      path.join(yamlProjectDir, "config.yaml"),
      'token: "super-yaml-secret"\n',
    );

    const yamlBlocked = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      yamlProjectDir,
    ]);
    expect(yamlBlocked.exitCode).not.toBe(0);
    expect(yamlBlocked.stderr).toContain(
      "cannot diff secret-bearing yaml file <config.yaml> against disk",
    );
    expect(yamlBlocked.stdout).not.toContain("super-yaml-secret");
    expect(yamlBlocked.stderr).not.toContain("super-yaml-secret");
  });

  test("diff --disk supports --rebase and --flat", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-disk-rebase-"),
    );
    const rebaseDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-disk-rebase-out-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({ host: "string" });
export const config = makeConfig(
  makeEnv(Schema, { host: "rebased.internal" }),
  { file: "config.env", dirs: ["api"], keys: [".host"] },
);
`,
    );

    const genRebase = await runCli([
      "generate",
      "prod",
      "--cwd",
      projectDir,
      "--rebase",
      rebaseDir,
    ]);
    expect(genRebase.exitCode).toBe(0);

    const diffRebase = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      projectDir,
      "--rebase",
      rebaseDir,
    ]);
    expect(diffRebase.exitCode).toBe(0);
    expect(diffRebase.stdout).toBe("");

    const genFlat = await runCli([
      "generate",
      "prod",
      "--cwd",
      projectDir,
      "--rebase",
      rebaseDir,
      "--flat",
    ]);
    expect(genFlat.exitCode).toBe(0);

    const diffFlat = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      projectDir,
      "--rebase",
      rebaseDir,
      "--flat",
    ]);
    expect(diffFlat.exitCode).toBe(0);
    expect(diffFlat.stdout).toBe("");
  });

  test("supports --version/-v, strict command flag validation, and safe env-example quoting", async () => {
    for (const versionArg of ["--version", "-v", "version"]) {
      const versionResult = await runCli([versionArg]);
      expect(versionResult.exitCode).toBe(0);
      expect(versionResult.stdout.trim()).toBe("2.5.0");
    }

    const dryRunCheck = await runCli(["check", "--dry-run"]);
    expect(dryRunCheck.exitCode).not.toBe(0);
    expect(dryRunCheck.stderr).toContain(
      "--dry-run can only be used with generate, init, or import",
    );

    const plaintextDiff = await runCli([
      "diff",
      "dev",
      "prod",
      "--allow-plaintext-secrets",
    ]);
    expect(plaintextDiff.exitCode).not.toBe(0);
    expect(plaintextDiff.stderr).toContain(
      "--allow-plaintext-secrets can only be used with generate, manifest, kubernetes, or exec",
    );

    const rebaseCheck = await runCli(["check", "--rebase", "./out"]);
    expect(rebaseCheck.exitCode).not.toBe(0);
    expect(rebaseCheck.stderr).toContain(
      "--rebase can only be used with generate or diff --disk",
    );

    const noCommentsCheck = await runCli(["check", "--no-env-comments"]);
    expect(noCommentsCheck.exitCode).not.toBe(0);
    expect(noCommentsCheck.stderr).toContain(
      "--no-env-comments can only be used with generate or diff --disk",
    );

    const docsDir = await mkdtemp(path.join(tmpdir(), "genenvs-docs-quote-"));
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(docsDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  greeting: "string",
  multiline: "string",
  plain: "string",
});
export const config = makeConfig(
  makeEnv(Schema, {
    greeting: "hello # world $TEST",
    multiline: "line1\\nline2",
    plain: "simple",
  }),
  { file: ".env", dirs: ["."], keys: [".greeting", ".multiline", ".plain"] },
);
`,
    );

    const docsExample = await runCli([
      "docs",
      "prod",
      "--cwd",
      docsDir,
      "--format",
      "env-example",
    ]);
    expect(docsExample.exitCode).toBe(0);
    expect(docsExample.stdout).toContain('GREETING="hello # world \\$TEST"');
    expect(docsExample.stdout).toContain('MULTILINE="line1\\nline2"');
    expect(docsExample.stdout).toContain("PLAIN=simple");
  });

  test("diff --disk redacts multiline quoted secrets in .env files", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-disk-multiline-secret-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: "string",
  privateKey: type("string").configure({ secret: true }),
});
export const config = makeConfig(
  makeEnv(Schema, { host: "api.internal", privateKey: "line1\\nline2\\nline3" }),
  { file: ".env", dirs: ["."], keys: [".host", ".privateKey"] },
);
`,
    );

    await writeFile(
      path.join(projectDir, ".env"),
      [
        'HOST="drifted.internal"',
        'PRIVATEKEY="-----BEGIN SECRET KEY-----',
        "SECRET-MIDDLE-LINE-SHOULD-NOT-LEAK",
        '-----END SECRET KEY-----"',
        "",
      ].join("\n"),
    );

    const result = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      projectDir,
    ]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('-HOST="drifted.internal"');
    expect(result.stdout).toContain('+HOST="api.internal"');
    expect(result.stdout).not.toContain("BEGIN SECRET KEY");
    expect(result.stdout).not.toContain("SECRET-MIDDLE-LINE-SHOULD-NOT-LEAK");
    expect(result.stdout).not.toContain("END SECRET KEY");
  });

  test("exec forwards SIGTERM to child process and rejects --project on list/init", async () => {
    const projectDir = await createProject();

    for (const cmd of ["list", "init"]) {
      const rejected = await runCli([
        cmd,
        "--cwd",
        projectDir,
        "--project",
        "api",
      ]);
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.stderr).toContain(`--project cannot be used with ${cmd}`);
    }

    const subprocess = Bun.spawn(
      [
        process.execPath,
        "dist/index.js",
        "exec",
        "dev",
        "--cwd",
        projectDir,
        "--project",
        "web",
        "--",
        process.execPath,
        "-e",
        'process.on("SIGTERM", () => { console.log("CHILD_SIGTERM"); process.exit(0); }); console.log("READY"); setInterval(() => {}, 1000);',
      ],
      {
        cwd: PACKAGE_DIR,
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const reader = subprocess.stdout.getReader();
    const decoder = new TextDecoder();
    let stdout = "";
    while (!stdout.includes("READY")) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += decoder.decode(value, { stream: true });
    }
    subprocess.kill("SIGTERM");
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      stdout += decoder.decode(value, { stream: true });
    }
    const [stderr, exitCode] = await Promise.all([
      new Response(subprocess.stderr).text(),
      subprocess.exited,
    ]);

    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("CHILD_SIGTERM");
  });

  test("supports --secrets-json and --secrets-yaml from files and stdin without leaking unselected secrets", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-stdin-secrets-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, secretEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: "string",
  dbPass: secretEnv("PIPE_DB_PASS", "Database password"),
  apiKey: secretEnv("PIPE_API_KEY", "API key"),
});
export const config = makeConfig(
  makeEnv(Schema, { host: "pipe.internal" }),
  { project: "api", file: ".env", dirs: ["api"], keys: [".host", ".dbPass", ".apiKey"] },
);
`,
    );

    const yamlExec = await runCli(
      [
        "exec",
        "prod",
        "--cwd",
        projectDir,
        "--secrets-yaml",
        "-",
        "--allow-plaintext-secrets",
        "--",
        process.execPath,
        "-e",
        "console.log(JSON.stringify({ db: process.env.DBPASS, api: process.env.APIKEY, extra: process.env.UNSELECTED_SECRET ?? null }))",
      ],
      PACKAGE_DIR,
      { PIPE_DB_PASS: undefined, PIPE_API_KEY: undefined },
      "PIPE_DB_PASS: yaml-db-pass\nPIPE_API_KEY: yaml-api-key\nUNSELECTED_SECRET: should-not-leak\n",
    );
    expect(yamlExec.exitCode).toBe(0);
    expect(JSON.parse(yamlExec.stdout.trim())).toEqual({
      db: "yaml-db-pass",
      api: "yaml-api-key",
      extra: null,
    });

    const jsonSecretsPath = path.join(projectDir, "secrets.json");
    await writeFile(
      jsonSecretsPath,
      JSON.stringify({
        PIPE_DB_PASS: "json-db-pass",
        PIPE_API_KEY: "json-api-key",
      }),
    );

    const jsonManifest = await runCli(
      [
        "manifest",
        "prod",
        "--cwd",
        projectDir,
        "--secrets-json",
        jsonSecretsPath,
        "--allow-plaintext-secrets",
      ],
      PACKAGE_DIR,
      { PIPE_DB_PASS: undefined, PIPE_API_KEY: undefined },
    );
    expect(jsonManifest.exitCode).toBe(0);
    expect(JSON.parse(jsonManifest.stdout).artifacts[0].content).toBe(
      'HOST="pipe.internal"\nDBPASS="json-db-pass"\nAPIKEY="json-api-key"\n',
    );

    const jsonStdinGen = await runCli(
      [
        "generate",
        "prod",
        "--cwd",
        projectDir,
        "--secrets-json",
        "-",
        "--allow-plaintext-secrets",
        "--no-env-comments",
      ],
      PACKAGE_DIR,
      { PIPE_DB_PASS: undefined, PIPE_API_KEY: undefined },
      JSON.stringify({
        PIPE_DB_PASS: "stdin-db-pass",
        PIPE_API_KEY: "stdin-api-key",
      }),
    );
    expect(jsonStdinGen.exitCode).toBe(0);
    expect(await readFile(path.join(projectDir, "api/.env"), "utf8")).toBe(
      'HOST="pipe.internal"\nDBPASS="stdin-db-pass"\nAPIKEY="stdin-api-key"\n',
    );

    const malformed = await runCli(
      [
        "manifest",
        "prod",
        "--cwd",
        projectDir,
        "--secrets-json",
        "-",
        "--allow-plaintext-secrets",
      ],
      PACKAGE_DIR,
      undefined,
      "{secret_payload_not_json",
    );
    expect(malformed.exitCode).not.toBe(0);
    expect(malformed.stderr).toContain("failed to parse JSON secrets input");
    expect(malformed.stderr).not.toContain("secret_payload_not_json");

    const bothFlags = await runCli([
      "manifest",
      "prod",
      "--cwd",
      projectDir,
      "--secrets-json",
      jsonSecretsPath,
      "--secrets-yaml",
      jsonSecretsPath,
    ]);
    expect(bothFlags.exitCode).not.toBe(0);
    expect(bothFlags.stderr).toContain(
      "--secrets-json, --secrets-yaml, and --secrets-env cannot be used together",
    );

    const wrongCmd = await runCli([
      "check",
      "--cwd",
      projectDir,
      "--secrets-json",
      jsonSecretsPath,
    ]);
    expect(wrongCmd.exitCode).not.toBe(0);
    expect(wrongCmd.stderr).toContain(
      "--secrets-json, --secrets-yaml, and --secrets-env can only be used with",
    );
  });

  test("secrets command inventories and verifies required secrets", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-secrets-cmd-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, secretEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: "string",
  dbPass: secretEnv("INV_DB_PASS", "Primary DB pass"),
  apiKey: secretEnv("INV_API_KEY", "Upstream API key"),
});
export const config = makeConfig(
  makeEnv(Schema, { host: "inv.internal" }),
  { project: "api", file: ".env", dirs: ["api"], keys: [".host", ".dbPass"] },
  { project: "worker", file: "worker.yaml", dirs: ["worker"], keys: [".apiKey"] },
);
`,
    );

    const listed = await runCli(
      ["secrets", "prod", "--cwd", projectDir],
      PACKAGE_DIR,
      { INV_DB_PASS: "hidden-val", INV_API_KEY: "hidden-key" },
    );
    expect(listed.exitCode).toBe(0);
    expect(listed.stdout).toContain(
      "INV_API_KEY  (projects: worker)  Upstream API key",
    );
    expect(listed.stdout).toContain(
      "INV_DB_PASS  (projects: api)  Primary DB pass",
    );
    expect(listed.stdout).not.toContain("hidden-val");
    expect(listed.stdout).not.toContain("hidden-key");

    const verifyMissing = await runCli(
      ["secrets", "prod", "--verify", "--cwd", projectDir],
      PACKAGE_DIR,
      { INV_DB_PASS: undefined, INV_API_KEY: undefined },
    );
    expect(verifyMissing.exitCode).not.toBe(0);
    expect(verifyMissing.stdout).toContain("✗ INV_API_KEY (missing)");
    expect(verifyMissing.stdout).toContain("✗ INV_DB_PASS (missing)");
    expect(verifyMissing.stderr).toContain(
      "missing 2 required secret environment variable(s): INV_API_KEY, INV_DB_PASS",
    );

    const verifyOk = await runCli(
      [
        "secrets",
        "prod",
        "--verify",
        "--cwd",
        projectDir,
        "--secrets-yaml",
        "-",
      ],
      PACKAGE_DIR,
      { INV_DB_PASS: undefined, INV_API_KEY: undefined },
      "INV_DB_PASS: ok1\nINV_API_KEY: ok2\n",
    );
    expect(verifyOk.exitCode).toBe(0);
    expect(verifyOk.stdout).toContain("✓ INV_API_KEY");
    expect(verifyOk.stdout).toContain("✓ INV_DB_PASS");
  });

  test("docs --format json-schema emits sanitized JSON Schema without leaking secrets", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-json-schema-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, secretEnv, type } from ${JSON.stringify(packageUrl)};
const SharedSecret = type("string")
  .configure({ secret: true, examples: ["shared-example-secret"] })
  .default("shared-default-secret");
const Schema = type({
  host: type("string").describe("API host").default("api.example.com"),
  port: type("number.integer").default(8443),
  db: {
    password: secretEnv("JSONSCHEMA_DB_PASS", "Database password"),
  },
  inlineSecret: type("string").configure({ secret: true }).default("inline-leak-if-kept"),
  sharedA: SharedSecret,
  sharedB: SharedSecret,
});
export const config = makeConfig(
  makeEnv(Schema, { host: "prod.example.com", db: {} }),
  { file: "config.yaml", dirs: ["."], keys: [".host", ".port", ".db", ".inlineSecret", ".sharedA", ".sharedB"] },
);
`,
    );

    for (const envMap of [
      { JSONSCHEMA_DB_PASS: undefined },
      { JSONSCHEMA_DB_PASS: "live-secret-should-not-appear" },
    ]) {
      const schemaOut = await runCli(
        ["docs", "prod", "--format", "json-schema", "--cwd", projectDir],
        PACKAGE_DIR,
        envMap,
      );
      expect(schemaOut.exitCode).toBe(0);
      expect(schemaOut.stdout).not.toContain("live-secret-should-not-appear");
      expect(schemaOut.stdout).not.toContain("__GENENVS_MISSING_SECRET__");
      expect(schemaOut.stdout).not.toContain("inline-leak-if-kept");
      expect(schemaOut.stdout).not.toContain("shared-example-secret");
      expect(schemaOut.stdout).not.toContain("shared-default-secret");

      const parsed = JSON.parse(schemaOut.stdout) as {
        properties: {
          host: { type: string; description: string; default: string };
          port: { type: string; default: number };
          db: {
            properties: {
              password: {
                type: string;
                description: string;
                writeOnly: boolean;
                "x-source-env": string;
                default?: unknown;
              };
            };
          };
          inlineSecret: {
            type: string;
            writeOnly: boolean;
            default?: unknown;
          };
        };
      };
      expect(parsed.properties.host).toMatchObject({
        type: "string",
        description: "API host",
        default: "api.example.com",
      });
      expect(parsed.properties.port.default).toBe(8443);
      expect(parsed.properties.db.properties.password).toMatchObject({
        type: "string",
        description: "Database password",
        writeOnly: true,
        "x-source-env": "JSONSCHEMA_DB_PASS",
      });
      expect(parsed.properties.db.properties.password.default).toBeUndefined();
      expect(parsed.properties.inlineSecret.writeOnly).toBe(true);
      expect(parsed.properties.inlineSecret.default).toBeUndefined();
    }

    const rejectedProject = await runCli([
      "docs",
      "prod",
      "--format",
      "json-schema",
      "--project",
      "api",
      "--cwd",
      projectDir,
    ]);
    expect(rejectedProject.exitCode).not.toBe(0);
    expect(rejectedProject.stderr).toContain(
      "--project cannot be used with docs --format json-schema",
    );
  });

  test("generate --watch regenerates on *.env.ts changes and shuts down on SIGTERM", async () => {
    const projectDir = await mkdtemp(path.join(tmpdir(), "genenvs-watch-"));
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    const envFile = path.join(projectDir, "local.env.ts");
    const outFile = path.join(projectDir, "app.env");
    await writeFile(
      envFile,
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({ greeting: "string" });
export const config = makeConfig(
  makeEnv(Schema, { greeting: "first" }),
  { file: "app.env", dirs: ["."], keys: [".greeting"] },
);
`,
    );

    const invalidWatch = await runCli([
      "check",
      "--watch",
      "--cwd",
      projectDir,
    ]);
    expect(invalidWatch.exitCode).not.toBe(0);
    expect(invalidWatch.stderr).toContain(
      "--watch can only be used with generate",
    );

    const invalidWatchStdin = await runCli([
      "generate",
      "local",
      "--watch",
      "--secrets-yaml",
      "-",
      "--cwd",
      projectDir,
    ]);
    expect(invalidWatchStdin.exitCode).not.toBe(0);
    expect(invalidWatchStdin.stderr).toContain(
      "--watch cannot be used with stdin secrets (-)",
    );

    const subprocess = Bun.spawn(
      [
        process.execPath,
        CLI_ENTRY,
        "generate",
        "local",
        "--cwd",
        projectDir,
        "--no-env-comments",
        "--watch",
      ],
      {
        cwd: PACKAGE_DIR,
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const reader = subprocess.stdout.getReader();
    const decoder = new TextDecoder();
    let stdout = "";
    const waitForStdout = async (needle: string) => {
      while (!stdout.includes(needle)) {
        const { value, done } = await reader.read();
        if (value) {
          stdout += decoder.decode(value, { stream: true });
        }
        if (done) break;
      }
      if (!stdout.includes(needle)) {
        throw new Error(
          `Timed out waiting for ${JSON.stringify(needle)} in stdout:\n${stdout}`,
        );
      }
    };

    try {
      await waitForStdout("Watching ");
      expect(await readFile(outFile, "utf8")).toBe('GREETING="first"\n');

      await writeFile(
        envFile,
        `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({ greeting: "string" });
export const config = makeConfig(
  makeEnv(Schema, { greeting: "updated" }),
  { file: "app.env", dirs: ["."], keys: [".greeting"] },
);
`,
      );

      const updateDeadline = Date.now() + 4000;
      while (Date.now() < updateDeadline) {
        const content = await readFile(outFile, "utf8").catch(() => "");
        if (content === 'GREETING="updated"\n') break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await readFile(outFile, "utf8")).toBe('GREETING="updated"\n');
    } finally {
      subprocess.kill("SIGTERM");
      await reader.cancel().catch(() => {});
    }

    const exitCode = await subprocess.exited;
    expect(exitCode).toBe(0);
  });

  test("import scaffolds base.env.ts and multiple <env>.env.ts files that pass check and generate", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-import-cli-"),
    );
    await mkdir(path.join(projectDir, "node_modules/@atoc"), {
      recursive: true,
    });
    await symlink(
      PACKAGE_DIR,
      path.join(projectDir, "node_modules/@atoc/genenvs"),
      "dir",
    );
    await symlink(
      path.join(PACKAGE_DIR, "node_modules/arktype"),
      path.join(projectDir, "node_modules/arktype"),
      "dir",
    );

    await writeFile(
      path.join(projectDir, ".env.local"),
      [
        "# Service hostname",
        "HOST=localhost",
        "PORT=3000",
        "DEBUG=true",
        "API_TOKEN=local-secret-do-not-copy",
        "",
      ].join("\n"),
    );
    await writeFile(
      path.join(projectDir, ".env.prod"),
      [
        "HOST=api.example.com",
        "PORT=8443",
        "DEBUG=false",
        "API_TOKEN=prod-secret-do-not-copy",
        "",
      ].join("\n"),
    );

    const dryRun = await runCli([
      "import",
      "local=.env.local",
      "prod=.env.prod",
      "--cwd",
      projectDir,
      "--project",
      "api",
      "--dry-run",
    ]);
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.stdout).toContain("Would create");
    expect(dryRun.stdout).not.toContain("local-secret-do-not-copy");
    expect(dryRun.stdout).not.toContain("prod-secret-do-not-copy");
    expect(await pathExists(path.join(projectDir, "base.env.ts"))).toBe(false);

    const imported = await runCli([
      "import",
      "local=.env.local",
      "prod=.env.prod",
      "--cwd",
      projectDir,
      "--project",
      "api",
    ]);
    expect(imported.exitCode).toBe(0);
    expect(await pathExists(path.join(projectDir, "base.env.ts"))).toBe(true);
    expect(await pathExists(path.join(projectDir, "local.env.ts"))).toBe(true);
    expect(await pathExists(path.join(projectDir, "prod.env.ts"))).toBe(true);

    const prodTs = await readFile(path.join(projectDir, "prod.env.ts"), "utf8");
    expect(prodTs).not.toContain("prod-secret-do-not-copy");
    expect(prodTs).toContain('HOST: "api.example.com"');
    expect(prodTs).toContain("PORT: 8443");
    expect(prodTs).toContain("DEBUG: false");

    const checked = await runCli(["check", "--cwd", projectDir]);
    expect(checked.exitCode).toBe(0);
    expect(checked.stdout).toContain("✓ base");
    expect(checked.stdout).toContain("✓ local");
    expect(checked.stdout).toContain("✓ prod");

    const genProd = await runCli(
      [
        "generate",
        "prod",
        "--cwd",
        projectDir,
        "--secrets-yaml",
        "-",
        "--allow-plaintext-secrets",
        "--no-env-comments",
      ],
      PACKAGE_DIR,
      { API_TOKEN: undefined },
      "API_TOKEN: runtime-imported-secret\n",
    );
    expect(genProd.exitCode).toBe(0);
    expect(await readFile(path.join(projectDir, ".env"), "utf8")).toBe(
      'HOST="api.example.com"\nPORT=8443\nDEBUG=false\nAPI_TOKEN="runtime-imported-secret"\n',
    );

    const multiProject = await runCli([
      "import",
      "local=.env.local",
      "--cwd",
      projectDir,
      "--project",
      "api,web",
    ]);
    expect(multiProject.exitCode).not.toBe(0);
    expect(multiProject.stderr).toContain(
      "--project accepts a single project name with import",
    );
  });

  test("import --extract-secrets-yaml - emits pure YAML on stdout that round-trips via --secrets-yaml -", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-import-extract-cli-"),
    );
    await mkdir(path.join(projectDir, "node_modules/@atoc"), {
      recursive: true,
    });
    await symlink(
      PACKAGE_DIR,
      path.join(projectDir, "node_modules/@atoc/genenvs"),
      "dir",
    );
    await symlink(
      path.join(PACKAGE_DIR, "node_modules/arktype"),
      path.join(projectDir, "node_modules/arktype"),
      "dir",
    );

    await writeFile(
      path.join(projectDir, ".env.prod"),
      [
        "HOST=prod.example.com",
        "PORT=8443",
        "API_TOKEN=piped-secret-token",
        'DB_PASS="pass # with $dollar"',
        "",
      ].join("\n"),
    );

    const imported = await runCli([
      "import",
      "prod=.env.prod",
      "--cwd",
      projectDir,
      "--extract-secrets-yaml",
      "-",
    ]);
    expect(imported.exitCode).toBe(0);
    expect(imported.stderr).toContain("Created:");
    expect(Bun.YAML.parse(imported.stdout)).toEqual({
      API_TOKEN: "piped-secret-token",
      DB_PASS: "pass # with $dollar",
    });

    const prodTs = await readFile(path.join(projectDir, "prod.env.ts"), "utf8");
    const baseTs = await readFile(path.join(projectDir, "base.env.ts"), "utf8");
    expect(baseTs).not.toContain("piped-secret-token");
    expect(prodTs).not.toContain("piped-secret-token");

    const regenerated = await runCli(
      [
        "generate",
        "prod",
        "--cwd",
        projectDir,
        "--secrets-yaml",
        "-",
        "--allow-plaintext-secrets",
        "--no-env-comments",
      ],
      PACKAGE_DIR,
      { API_TOKEN: undefined, DB_PASS: undefined },
      imported.stdout,
    );
    expect(regenerated.exitCode).toBe(0);
    expect(await readFile(path.join(projectDir, ".env"), "utf8")).toBe(
      'HOST="prod.example.com"\nPORT=8443\nAPI_TOKEN="piped-secret-token"\nDB_PASS="pass # with \\$dollar"\n',
    );

    const wrongCmd = await runCli([
      "check",
      "--cwd",
      projectDir,
      "--extract-secrets-yaml",
      "-",
    ]);
    expect(wrongCmd.exitCode).not.toBe(0);
    expect(wrongCmd.stderr).toContain(
      "--extract-secrets-yaml can only be used with import",
    );
  });

  test("supports --secrets-env from file and stdin with mutual exclusion and safe errors", async () => {
    const projectDir = await createProject();
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `import { makeConfig, makeEnv, secretEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: "string",
  dbPass: secretEnv("ENV_DB_PASS", "DB password"),
  apiKey: secretEnv("ENV_API_KEY", "API key"),
});
export const config = makeConfig(
  makeEnv(Schema, { host: "env.internal" }),
  { project: "api", file: ".env", dirs: ["api"], keys: [".host", ".dbPass", ".apiKey"] },
);
`,
    );

    const stdinExec = await runCli(
      [
        "exec",
        "prod",
        "--cwd",
        projectDir,
        "--secrets-env",
        "-",
        "--allow-plaintext-secrets",
        "--",
        process.execPath,
        "-e",
        "console.log(JSON.stringify({ db: process.env.DBPASS, api: process.env.APIKEY, extra: process.env.EXTRA ?? null }))",
      ],
      PACKAGE_DIR,
      { ENV_DB_PASS: undefined, ENV_API_KEY: undefined },
      'export ENV_DB_PASS="env-db # pass"\nENV_API_KEY=env-api-key\nEXTRA=ignored\n',
    );
    expect(stdinExec.exitCode).toBe(0);
    expect(JSON.parse(stdinExec.stdout.trim())).toEqual({
      db: "env-db # pass",
      api: "env-api-key",
      extra: null,
    });

    const envSecretsPath = path.join(projectDir, "secrets.env");
    await writeFile(
      envSecretsPath,
      "ENV_DB_PASS=file-db-pass\nENV_API_KEY=file-api-key\n",
    );
    const verify = await runCli(
      [
        "secrets",
        "prod",
        "--cwd",
        projectDir,
        "--secrets-env",
        envSecretsPath,
        "--verify",
      ],
      PACKAGE_DIR,
      { ENV_DB_PASS: undefined, ENV_API_KEY: undefined },
    );
    expect(verify.exitCode).toBe(0);
    expect(verify.stdout).toContain("✓ ENV_API_KEY");
    expect(verify.stdout).toContain("✓ ENV_DB_PASS");

    const malformed = await runCli(
      [
        "manifest",
        "prod",
        "--cwd",
        projectDir,
        "--secrets-env",
        "-",
        "--allow-plaintext-secrets",
      ],
      PACKAGE_DIR,
      undefined,
      'BROKEN_KEY="unterminated_secret_payload\n',
    );
    expect(malformed.exitCode).not.toBe(0);
    expect(malformed.stderr).toContain("failed to parse ENV secrets input");
    expect(malformed.stderr).not.toContain("unterminated_secret_payload");

    const conflict = await runCli([
      "secrets",
      "prod",
      "--cwd",
      projectDir,
      "--secrets-env",
      envSecretsPath,
      "--secrets-yaml",
      "-",
    ]);
    expect(conflict.exitCode).not.toBe(0);
    expect(conflict.stderr).toContain(
      "--secrets-json, --secrets-yaml, and --secrets-env cannot be used together",
    );

    const watchStdin = await runCli([
      "generate",
      "prod",
      "--cwd",
      projectDir,
      "--watch",
      "--secrets-env",
      "-",
    ]);
    expect(watchStdin.exitCode).not.toBe(0);
    expect(watchStdin.stderr).toContain(
      "--watch cannot be used with stdin secrets (-)",
    );
  });

  test("kubernetes --only external-secret emits valid ExternalSecret YAML without decryption", async () => {
    const projectDir = await createProject();
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `import { makeConfig, makeEnv, secretEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: "string",
  dbPass: secretEnv("EXT_DB_PASS", "DB password"),
  apiKey: secretEnv("EXT_API_KEY", "API key"),
});
export const config = makeConfig(
  makeEnv(Schema, { host: "k8s.internal" }),
  { project: "api", file: ".env", dirs: ["api"], keys: [".host", ".dbPass", ".apiKey"] },
);
`,
    );

    const defaultOut = await runCli(
      [
        "kubernetes",
        "prod",
        "--cwd",
        projectDir,
        "--only",
        "external-secret",
        "--namespace",
        "prod",
      ],
      PACKAGE_DIR,
      { EXT_DB_PASS: undefined, EXT_API_KEY: undefined },
    );
    expect(defaultOut.exitCode).toBe(0);
    expect(Bun.YAML.parse(defaultOut.stdout)).toEqual({
      apiVersion: "external-secrets.io/v1",
      kind: "ExternalSecret",
      metadata: {
        name: "genenvs-api-prod-secrets",
        namespace: "prod",
      },
      spec: {
        secretStoreRef: {
          name: "default",
          kind: "ClusterSecretStore",
        },
        target: {
          name: "genenvs-api-prod-secrets",
        },
        data: [
          {
            secretKey: "APIKEY",
            remoteRef: { key: "prod/api/EXT_API_KEY" },
          },
          {
            secretKey: "DBPASS",
            remoteRef: { key: "prod/api/EXT_DB_PASS" },
          },
        ],
      },
    });

    const customOut = await runCli(
      [
        "kubernetes",
        "prod",
        "--cwd",
        projectDir,
        "--only",
        "external-secret",
        "--secret-store",
        "vault-backend",
        "--secret-store-kind",
        "SecretStore",
        "--remote-key-prefix",
        "kv/data/myapp/",
      ],
      PACKAGE_DIR,
      { EXT_DB_PASS: undefined, EXT_API_KEY: undefined },
    );
    expect(customOut.exitCode).toBe(0);
    expect(Bun.YAML.parse(customOut.stdout)).toEqual({
      apiVersion: "external-secrets.io/v1",
      kind: "ExternalSecret",
      metadata: {
        name: "genenvs-api-prod-secrets",
      },
      spec: {
        secretStoreRef: {
          name: "vault-backend",
          kind: "SecretStore",
        },
        target: {
          name: "genenvs-api-prod-secrets",
        },
        data: [
          {
            secretKey: "APIKEY",
            remoteRef: { key: "kv/data/myapp/EXT_API_KEY" },
          },
          {
            secretKey: "DBPASS",
            remoteRef: { key: "kv/data/myapp/EXT_DB_PASS" },
          },
        ],
      },
    });

    const invalidFlag = await runCli([
      "kubernetes",
      "prod",
      "--cwd",
      projectDir,
      "--only",
      "configmap",
      "--secret-store",
      "vault-backend",
    ]);
    expect(invalidFlag.exitCode).not.toBe(0);
    expect(invalidFlag.stderr).toContain(
      "--secret-store, --secret-store-kind, and --remote-key-prefix can only be used with kubernetes --only external-secret",
    );
  });

  test("diff --all --disk checks every non-base environment against disk", async () => {
    const projectDir = await mkdtemp(path.join(tmpdir(), "genenvs-diff-all-"));
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "base.env.ts"),
      `import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
export const EnvSchema = type({ env: "string", host: "string" });
export const baseEnv = makeEnv(EnvSchema, { env: "base", host: "base.internal" });
export const config = makeConfig(baseEnv, {
  project: "api",
  file: ".env",
  dirs: ["api"],
  keys: [".env", ".host"],
});
`,
    );
    await mkdir(path.join(projectDir, "stage-out"), { recursive: true });
    await mkdir(path.join(projectDir, "prod-out"), { recursive: true });

    await writeFile(
      path.join(projectDir, "stage.env.ts"),
      `import { makeConfig, makeEnv } from ${JSON.stringify(packageUrl)};
import { EnvSchema, baseEnv } from "./base.env";
export const config = makeConfig(
  makeEnv(EnvSchema, baseEnv, { env: "stage", host: "stage.internal" }),
  { project: "api", file: ".env", dirs: ["stage-out"], keys: [".env", ".host"] },
);
`,
    );
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `import { makeConfig, makeEnv } from ${JSON.stringify(packageUrl)};
import { EnvSchema, baseEnv } from "./base.env";
export const config = makeConfig(
  makeEnv(EnvSchema, baseEnv, { env: "prod", host: "prod.internal" }),
  { project: "api", file: ".env", dirs: ["prod-out"], keys: [".env", ".host"] },
);
`,
    );
    await writeFile(
      path.join(projectDir, "local.override.env.ts"),
      `import { makeConfig, makeEnv } from ${JSON.stringify(packageUrl)};
import { EnvSchema, baseEnv } from "./base.env";
export const config = makeConfig(
  makeEnv(EnvSchema, baseEnv, { env: "local-override", host: "127.0.0.1" }),
  { project: "api", file: ".env", dirs: ["override-out"], keys: [".env", ".host"] },
);
`,
    );

    expect(
      (await runCli(["generate", "stage", "--cwd", projectDir])).exitCode,
    ).toBe(0);
    expect(
      (await runCli(["generate", "prod", "--cwd", projectDir])).exitCode,
    ).toBe(0);

    const synced = await runCli([
      "diff",
      "--all",
      "--disk",
      "--cwd",
      projectDir,
    ]);
    expect(synced.exitCode).toBe(0);
    expect(synced.stdout.trim()).toBe("");

    await writeFile(
      path.join(projectDir, "prod-out/.env"),
      'ENV="prod"\nHOST="stale.internal"\n',
    );
    const drifted = await runCli([
      "diff",
      "--all",
      "--disk",
      "--cwd",
      projectDir,
    ]);
    expect(drifted.exitCode).toBe(1);
    expect(drifted.stdout).toContain("+++ prod:prod-out/.env");
    expect(drifted.stdout).toContain('-HOST="stale.internal"');
    expect(drifted.stdout).toContain('+HOST="prod.internal"');

    const badArg = await runCli([
      "diff",
      "--all",
      "--disk",
      "prod",
      "--cwd",
      projectDir,
    ]);
    expect(badArg.exitCode).not.toBe(0);
    expect(badArg.stderr).toContain(
      "diff --all --disk takes no environment name arguments",
    );

    const missingDisk = await runCli(["diff", "--all", "--cwd", projectDir]);
    expect(missingDisk.exitCode).not.toBe(0);
    expect(missingDisk.stderr).toContain(
      "--all can only be used with diff --disk",
    );
  });

  test("explain traces ENV keys and schema dot-paths without revealing secrets", async () => {
    const projectDir = await createProject();
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `import { makeConfig, makeEnv, secretEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  database: {
    host: type("string").describe("Primary DB host"),
    pass: secretEnv("EXPLAIN_DB_PASS", "Primary DB password"),
  },
});
export const config = makeConfig(
  makeEnv(Schema, { database: { host: "db.prod.internal" } }),
  { project: "api", file: ".env", dirs: ["api"], keys: [".database"] },
  { project: "worker", file: "worker.yaml", dirs: ["worker"], stripPrefix: ".database", keys: [".database"] },
);
`,
    );

    const publicVar = await runCli([
      "explain",
      "prod",
      "DATABASE_HOST",
      "--cwd",
      projectDir,
    ]);
    expect(publicVar.exitCode).toBe(0);
    expect(publicVar.stdout).toContain("Env var:     DATABASE_HOST");
    expect(publicVar.stdout).toContain("Value:       db.prod.internal");
    expect(publicVar.stdout).toContain("Secret:      no");
    expect(publicVar.stdout).toContain("Description: Primary DB host");
    expect(publicVar.stdout).toContain("Schema path: database.host");
    expect(publicVar.stdout).toContain(
      "- api: api/.env (env, schema: database.host)",
    );

    const secretVar = await runCli(
      ["explain", "prod", "DATABASE_PASS", "--cwd", projectDir],
      PACKAGE_DIR,
      { EXPLAIN_DB_PASS: "super-secret-value" },
    );
    expect(secretVar.exitCode).toBe(0);
    expect(secretVar.stdout).toContain("Value:       [REDACTED]");
    expect(secretVar.stdout).toContain("Secret:      yes");
    expect(secretVar.stdout).toContain("Source env:  EXPLAIN_DB_PASS (set)");
    expect(secretVar.stdout).not.toContain("super-secret-value");

    const schemaPath = await runCli([
      "explain",
      "prod",
      ".database.host",
      "--cwd",
      projectDir,
    ]);
    expect(schemaPath.exitCode).toBe(0);
    expect(schemaPath.stdout).toContain("Schema path: database.host");
    expect(schemaPath.stdout).toContain("Value:       db.prod.internal");
    expect(schemaPath.stdout).toContain(
      "- api: api/.env (env, var: DATABASE_HOST)",
    );
    expect(schemaPath.stdout).toContain("- worker: worker/worker.yaml (yaml)");

    const schemaPropertyRejected = await runCli([
      "explain",
      "prod",
      "$schema",
      "--cwd",
      projectDir,
    ]);
    expect(schemaPropertyRejected.exitCode).not.toBe(0);
    expect(schemaPropertyRejected.stderr).toContain(
      "not found in schema or selected projects",
    );

    const parentSecretRedacted = await runCli(
      ["explain", "prod", "database", "--cwd", projectDir],
      PACKAGE_DIR,
      { EXPLAIN_DB_PASS: undefined },
    );
    expect(parentSecretRedacted.exitCode).toBe(0);
    expect(parentSecretRedacted.stdout).toContain("Value:       [REDACTED]");
    expect(parentSecretRedacted.stdout).toContain("Secret:      yes");
    expect(parentSecretRedacted.stdout).not.toContain(
      "__GENENVS_MISSING_SECRET__",
    );

    const withPipedYaml = await runCli(
      [
        "explain",
        "prod",
        "DATABASE_PASS",
        "--cwd",
        projectDir,
        "--secrets-yaml",
        "-",
      ],
      PACKAGE_DIR,
      { EXPLAIN_DB_PASS: undefined },
      "EXPLAIN_DB_PASS: piped-secret-never-printed\n",
    );
    expect(withPipedYaml.exitCode).toBe(0);
    expect(withPipedYaml.stdout).toContain("Value:       [REDACTED]");
    expect(withPipedYaml.stdout).toContain(
      "Source env:  EXPLAIN_DB_PASS (set)",
    );
    expect(withPipedYaml.stdout).not.toContain("piped-secret-never-printed");

    const unknown = await runCli([
      "explain",
      "prod",
      "NO_SUCH_KEY",
      "--cwd",
      projectDir,
    ]);
    expect(unknown.exitCode).not.toBe(0);
    expect(unknown.stderr).toContain(
      "not found in schema or selected projects",
    );
  });

  test("explain prints per-target values when multiple projects emit the same ENV var differently", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-explain-multi-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  alpha: { host: "string" },
  beta: { host: "string" },
});
export const config = makeConfig(
  makeEnv(Schema, { alpha: { host: "alpha.internal" }, beta: { host: "beta.internal" } }),
  { project: "alpha", file: ".env", dirs: ["alpha"], stripPrefix: ".alpha", keys: [".alpha"] },
  { project: "beta", file: ".env", dirs: ["beta"], stripPrefix: ".beta", keys: [".beta"] },
);
`,
    );

    const out = await runCli(["explain", "prod", "HOST", "--cwd", projectDir]);
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toContain("Value:       (varies by target)");
    expect(out.stdout).toContain(
      "- alpha: alpha/.env (env, schema: alpha.host, value: alpha.internal, secret: no)",
    );
    expect(out.stdout).toContain(
      "- beta: beta/.env (env, schema: beta.host, value: beta.internal, secret: no)",
    );
  });

  test("handles UTF-8 BOM secrets input, kubernetes --only gitops, DNS subdomain stores, and prefix control-char checks", async () => {
    const projectDir = await createProject();
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `import { makeConfig, makeEnv, secretEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: "string",
  dbPass: secretEnv("GITOPS_DB_PASS", "DB password"),
});
export const config = makeConfig(
  makeEnv(Schema, { host: "gitops.internal" }),
  { project: "api", file: ".env", dirs: ["api"], keys: [".host", ".dbPass"] },
);
`,
    );

    const bomVerify = await runCli(
      [
        "secrets",
        "prod",
        "--cwd",
        projectDir,
        "--secrets-env",
        "-",
        "--verify",
      ],
      PACKAGE_DIR,
      { GITOPS_DB_PASS: undefined },
      "\uFEFFGITOPS_DB_PASS=bom-secret\n",
    );
    expect(bomVerify.exitCode).toBe(0);
    expect(bomVerify.stdout).toContain("✓ GITOPS_DB_PASS");

    const bomJsonVerify = await runCli(
      [
        "secrets",
        "prod",
        "--cwd",
        projectDir,
        "--secrets-json",
        "-",
        "--verify",
      ],
      PACKAGE_DIR,
      { GITOPS_DB_PASS: undefined },
      '\uFEFF{"GITOPS_DB_PASS":"bom-json-secret"}',
    );
    expect(bomJsonVerify.exitCode).toBe(0);
    expect(bomJsonVerify.stdout).toContain("✓ GITOPS_DB_PASS");

    const gitopsOut = await runCli(
      [
        "kubernetes",
        "prod",
        "--cwd",
        projectDir,
        "--only",
        "gitops",
        "--namespace",
        "prod",
        "--secret-store",
        "vault.prod.internal",
        "--remote-key-prefix",
        "kv/prod/api",
      ],
      PACKAGE_DIR,
      { GITOPS_DB_PASS: undefined },
    );
    expect(gitopsOut.exitCode).toBe(0);
    const docs = gitopsOut.stdout
      .split(/\n---\n/)
      .map((doc) => Bun.YAML.parse(doc));
    expect(docs).toEqual([
      {
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: { name: "genenvs-api-prod", namespace: "prod" },
        data: { HOST: "gitops.internal" },
      },
      {
        apiVersion: "external-secrets.io/v1",
        kind: "ExternalSecret",
        metadata: { name: "genenvs-api-prod-secrets", namespace: "prod" },
        spec: {
          secretStoreRef: {
            name: "vault.prod.internal",
            kind: "ClusterSecretStore",
          },
          target: { name: "genenvs-api-prod-secrets" },
          data: [
            {
              secretKey: "DBPASS",
              remoteRef: { key: "kv/prod/api/GITOPS_DB_PASS" },
            },
          ],
        },
      },
    ]);

    const badPrefix = await runCli([
      "kubernetes",
      "prod",
      "--cwd",
      projectDir,
      "--only",
      "external-secret",
      "--remote-key-prefix",
      "bad\nprefix",
    ]);
    expect(badPrefix.exitCode).not.toBe(0);
    expect(badPrefix.stderr).toContain(
      "--remote-key-prefix cannot contain control characters",
    );
  });

  test("supports per-command help without interfering with exec child --help", async () => {
    const commandChecks = [
      {
        cmd: "generate",
        expected: ["genenvs generate <env-name>", "--watch"],
        unexpected: ["--secret-store-kind"],
      },
      {
        cmd: "kubernetes",
        expected: ["genenvs kubernetes <env-name>", "--secret-store-kind"],
        unexpected: ["--extract-secrets-yaml"],
      },
      {
        cmd: "exec",
        expected: ["genenvs exec <env-name>", "--allow-plaintext-secrets"],
        unexpected: ["--rebase"],
      },
      {
        cmd: "import",
        expected: [
          "genenvs import <file | name=file>",
          "--extract-secrets-yaml",
        ],
        unexpected: ["--watch"],
      },
      {
        cmd: "init",
        expected: ["genenvs init [dir] [options]", "--dry-run"],
        unexpected: ["--secret-store-kind"],
      },
    ];

    for (const check of commandChecks) {
      for (const args of [
        [check.cmd, "--help"],
        [check.cmd, "-h"],
        ["help", check.cmd],
      ]) {
        const result = await runCli(args);
        expect(result.exitCode).toBe(0);
        for (const snippet of check.expected) {
          expect(result.stdout).toContain(snippet);
        }
        for (const snippet of check.unexpected) {
          expect(result.stdout).not.toContain(snippet);
        }
      }
    }

    const unknownHelp = await runCli(["help", "unknown-cmd"]);
    expect(unknownHelp.exitCode).not.toBe(0);
    expect(unknownHelp.stderr).toContain("Unknown command: unknown-cmd");

    const projectDir = await createProject();
    const execHelpForward = await runCli([
      "exec",
      "dev",
      "--cwd",
      projectDir,
      "--project",
      "api",
      "--",
      "sh",
      "-c",
      'printf "%s" "$1"',
      "_",
      "--help",
    ]);
    expect(execHelpForward.exitCode).toBe(0);
    expect(execHelpForward.stdout.trim()).toBe("--help");
    expect(execHelpForward.stdout).not.toContain("genenvs exec <env-name>");
  });

  test("init scaffolds modern getEnvVar, secretEnv guidance, and bunx next steps", async () => {
    const initRoot = await mkdtemp(path.join(tmpdir(), "genenvs-init-modern-"));
    const init = await runCli(["init"], initRoot);
    expect(init.exitCode).toBe(0);
    expect(init.stdout).toContain("bunx genenvs check");
    expect(init.stdout).not.toContain("bunx genenvs check --cwd");
    expect(init.stdout).toContain("bunx genenvs diff local prod");
    expect(init.stdout).toContain("bunx genenvs generate local --out-dir .");
    expect(init.stdout).toContain("bunx genenvs exec local");

    const baseContent = await readFile(
      path.join(initRoot, "envs", "base.env.ts"),
      "utf8",
    );
    expect(baseContent).toContain('.describe("Database host")');
    expect(baseContent).toContain("secretEnv");
    expect(baseContent).toContain(
      "https://github.com/pleclech/genenvs/blob/main/docs/secrets.md",
    );
    expect(baseContent).not.toContain("see docs/secrets.md");

    const prodContent = await readFile(
      path.join(initRoot, "envs", "prod.env.ts"),
      "utf8",
    );
    expect(prodContent).toContain("getEnvVar(");
    expect(prodContent).toContain("lazy schema .default() functions");
    expect(prodContent).not.toContain("envVar(");

    const customInit = await runCli(["init", "env-examples"], initRoot);
    expect(customInit.exitCode).toBe(0);
    expect(customInit.stdout).toContain(
      "bunx genenvs check --cwd env-examples",
    );
    expect(customInit.stdout).toContain(
      "bunx genenvs diff local prod --cwd env-examples",
    );
    expect(customInit.stdout).toContain(
      "bunx genenvs generate local --cwd env-examples --out-dir .",
    );
    expect(customInit.stdout).toContain(
      "bunx genenvs exec local --cwd env-examples",
    );
  });

  test("import resolves caller-relative inputs, creates missing --cwd dir, and extracts secrets relative to caller cwd", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "genenvs-import-cwd-"));
    await mkdir(path.join(repoRoot, "node_modules/@atoc"), {
      recursive: true,
    });
    await symlink(
      PACKAGE_DIR,
      path.join(repoRoot, "node_modules/@atoc/genenvs"),
      "dir",
    );
    await symlink(
      path.join(PACKAGE_DIR, "node_modules/arktype"),
      path.join(repoRoot, "node_modules/arktype"),
      "dir",
    );

    await writeFile(
      path.join(repoRoot, ".env"),
      "HOST=localhost\nPORT=3000\nAPI_TOKEN=local-secret-value\n",
    );

    const dryRun = await runCli(
      [
        "import",
        ".env",
        "--cwd",
        "envs",
        "--extract-secrets-yaml",
        ".secrets.local.yaml",
        "--dry-run",
      ],
      repoRoot,
    );
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.stdout).toContain("Would create");
    expect(await pathExists(path.join(repoRoot, "envs"))).toBe(false);
    expect(await pathExists(path.join(repoRoot, ".secrets.local.yaml"))).toBe(
      false,
    );

    const imported = await runCli(
      [
        "import",
        ".env",
        "--cwd",
        "envs",
        "--extract-secrets-yaml",
        ".secrets.local.yaml",
      ],
      repoRoot,
    );
    expect(imported.exitCode).toBe(0);
    expect(await pathExists(path.join(repoRoot, "envs/base.env.ts"))).toBe(
      true,
    );
    expect(await pathExists(path.join(repoRoot, "envs/local.env.ts"))).toBe(
      true,
    );
    expect(await pathExists(path.join(repoRoot, ".secrets.local.yaml"))).toBe(
      true,
    );
    expect(
      await pathExists(path.join(repoRoot, "envs/.secrets.local.yaml")),
    ).toBe(false);

    const extractedYaml = await readFile(
      path.join(repoRoot, ".secrets.local.yaml"),
      "utf8",
    );
    expect(Bun.YAML.parse(extractedYaml)).toEqual({
      API_TOKEN: "local-secret-value",
    });

    const checked = await runCli(["check", "--cwd", "envs"], repoRoot);
    expect(checked.exitCode).toBe(0);
  });

  test("exec resolves --secrets-yaml from caller cwd and runs child process in caller cwd when --cwd is used", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "genenvs-exec-cwd-"));
    const envsDir = path.join(repoRoot, "envs");
    await mkdir(envsDir, { recursive: true });
    const packageUrl = pathToFileURL(CLI_ENTRY).href;

    await writeFile(
      path.join(envsDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, secretEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: "string",
  dbPass: secretEnv("DB_PASS", "Database password"),
});
export const config = makeConfig(
  makeEnv(Schema, { host: "10.0.1.10" }),
  { project: "api", file: ".env", dirs: ["api"], keys: [".host", ".dbPass"] },
);
`,
    );

    await writeFile(
      path.join(repoRoot, ".secrets.prod.yaml"),
      "DB_PASS: caller-root-secret\n",
    );

    const execResult = await runCli(
      [
        "exec",
        "prod",
        "--cwd",
        "envs",
        "--secrets-yaml",
        ".secrets.prod.yaml",
        "--allow-plaintext-secrets",
        "--",
        process.execPath,
        "-e",
        "console.log(JSON.stringify({ cwd: process.cwd(), host: process.env.HOST, dbPass: process.env.DBPASS }))",
      ],
      repoRoot,
      { DB_PASS: undefined },
    );

    expect(execResult.exitCode).toBe(0);
    expect(execResult.stderr).toBe("");
    const parsed = JSON.parse(execResult.stdout.trim()) as {
      cwd: string;
      host: string;
      dbPass: string;
    };
    expect(await realpath(parsed.cwd)).toBe(await realpath(repoRoot));
    expect(parsed.host).toBe("10.0.1.10");
    expect(parsed.dbPass).toBe("caller-root-secret");
  });

  test("init defaults to ./envs, supports custom [dir], and rejects extra arguments", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "genenvs-init-envs-"));

    const badArgs = await runCli(["init", "envs", "extra"], repoRoot);
    expect(badArgs.exitCode).not.toBe(0);
    expect(badArgs.stderr).toContain("at most one argument");

    const initDefault = await runCli(["init"], repoRoot);
    expect(initDefault.exitCode).toBe(0);
    expect(initDefault.stdout).toContain("bunx genenvs check");
    expect(initDefault.stdout).not.toContain("bunx genenvs check --cwd");
    expect(initDefault.stdout).toContain(
      "bunx genenvs generate local --out-dir .",
    );

    for (const file of [
      "base.env.ts",
      "local.env.ts",
      "prod.env.ts",
      "README.md",
    ]) {
      expect(await pathExists(path.join(repoRoot, "envs", file))).toBe(true);
    }

    const initCustom = await runCli(["init", "custom-envs"], repoRoot);
    expect(initCustom.exitCode).toBe(0);
    expect(initCustom.stdout).toContain("bunx genenvs check --cwd custom-envs");
    expect(initCustom.stdout).toContain(
      "bunx genenvs generate local --cwd custom-envs --out-dir .",
    );
    expect(
      await pathExists(path.join(repoRoot, "custom-envs", "base.env.ts")),
    ).toBe(true);
  });

  test("resolves --rebase relative to caller cwd even when --cwd is explicit", async () => {
    const repoRoot = await mkdtemp(
      path.join(tmpdir(), "genenvs-rebase-caller-cwd-"),
    );
    await mkdir(path.join(repoRoot, "node_modules/@atoc"), {
      recursive: true,
    });
    await symlink(
      PACKAGE_DIR,
      path.join(repoRoot, "node_modules/@atoc/genenvs"),
      "dir",
    );
    await symlink(
      path.join(PACKAGE_DIR, "node_modules/arktype"),
      path.join(repoRoot, "node_modules/arktype"),
      "dir",
    );

    const initCustom = await runCli(["init", "custom-envs"], repoRoot);
    expect(initCustom.exitCode).toBe(0);

    const genRoot = await runCli(
      ["generate", "local", "--cwd", "custom-envs", "--rebase", ".", "--flat"],
      repoRoot,
    );
    expect(genRoot.exitCode).toBe(0);
    expect(await pathExists(path.join(repoRoot, ".env"))).toBe(true);
    expect(await pathExists(path.join(repoRoot, "custom-envs/.env"))).toBe(
      false,
    );

    const diffRoot = await runCli(
      [
        "diff",
        "local",
        "--disk",
        "--cwd",
        "custom-envs",
        "--rebase",
        ".",
        "--flat",
      ],
      repoRoot,
    );
    expect(diffRoot.exitCode).toBe(0);
  });

  test("auto-discovers ./envs when --cwd is omitted and resolves --rebase from caller cwd", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "genenvs-auto-envs-"));
    await mkdir(path.join(repoRoot, "node_modules/@atoc"), {
      recursive: true,
    });
    await symlink(
      process.cwd(),
      path.join(repoRoot, "node_modules/@atoc/genenvs"),
      "dir",
    );

    const init = await runCli(["init", "envs"], repoRoot);
    expect(init.exitCode).toBe(0);

    const check = await runCli(["check"], repoRoot);
    expect(check.exitCode).toBe(0);
    expect(check.stdout).toContain("Checked 3 environments");

    const list = await runCli(["list"], repoRoot);
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain("local");
    expect(list.stdout).toContain("prod");

    const genRoot = await runCli(
      ["generate", "local", "--rebase", ".", "--flat"],
      repoRoot,
    );
    expect(genRoot.exitCode).toBe(0);
    expect(await pathExists(path.join(repoRoot, ".env"))).toBe(true);
    expect(await pathExists(path.join(repoRoot, "envs/.env"))).toBe(false);

    const execResult = await runCli(
      [
        "exec",
        "local",
        "--",
        process.execPath,
        "-e",
        "console.log(process.env.DATABASE_PORT)",
      ],
      repoRoot,
    );
    expect(execResult.exitCode).toBe(0);
    expect(execResult.stdout.trim()).toBe("5433");

    // Root *.env.ts takes precedence over ./envs auto-discovery
    await writeFile(
      path.join(repoRoot, "root.env.ts"),
      `
import { makeConfig, makeEnv, type } from "@atoc/genenvs";
const Schema = type({ marker: "string" });
export const config = makeConfig(
  makeEnv(Schema, { marker: "from-root" }),
  { project: "rootapp", file: ".env", dirs: ["."], keys: [".marker"] },
);
`,
    );

    const rootList = await runCli(["list"], repoRoot);
    expect(rootList.exitCode).toBe(0);
    expect(rootList.stdout).toContain("rootapp");
    expect(rootList.stdout).not.toContain("prod");
  });

  test("resolves @atoc/genenvs in a fresh folder with no node_modules", async () => {
    const freshRoot = await mkdtemp(
      path.join(tmpdir(), "genenvs-no-node-modules-"),
    );

    const init = await runCli(["init"], freshRoot);
    expect(init.exitCode).toBe(0);

    const check = await runCli(["check"], freshRoot);
    expect(check.exitCode).toBe(0);
    expect(check.stdout).toContain("Checked 3 environments");

    const dryRun = await runCli(["generate", "local", "--dry-run"], freshRoot);
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.stdout).toContain("DATABASE_PORT=5433");

    const baseContent = await readFile(
      path.join(freshRoot, "envs", "base.env.ts"),
      "utf8",
    );
    expect(baseContent.startsWith("// Welcome to genenvs!")).toBe(true);
    expect(baseContent).toContain("export const EnvSchema =");
  });

  test("version --help prints help and empty list prints helpful message", async () => {
    const versionHelp = await runCli(["version", "--help"]);
    expect(versionHelp.exitCode).toBe(0);
    expect(versionHelp.stdout).toContain(
      "Print the genenvs CLI version and exit.",
    );

    const leadingHelp = await runCli(["--cwd", "envs", "--help"]);
    expect(leadingHelp.exitCode).toBe(0);
    expect(leadingHelp.stdout).toContain(
      "genenvs - Environment Configuration Generator",
    );

    const leadingVersion = await runCli(["--cwd", "envs", "--version"]);
    expect(leadingVersion.exitCode).toBe(0);
    expect(leadingVersion.stdout.trim().length).toBeGreaterThan(0);

    const leadingVersionHelp = await runCli([
      "--cwd",
      "envs",
      "version",
      "--help",
    ]);
    expect(leadingVersionHelp.exitCode).toBe(0);
    expect(leadingVersionHelp.stdout).toContain(
      "Print the genenvs CLI version and exit.",
    );

    const emptyDir = await mkdtemp(path.join(tmpdir(), "genenvs-empty-list-"));
    const emptyList = await runCli(["list", "--cwd", emptyDir]);
    expect(emptyList.exitCode).toBe(0);
    expect(emptyList.stdout).toContain("No environment files found.");
    expect(emptyList.stdout).not.toContain("Available projects:");
  });

  test("distinguishes missing env files and missing config exports cleanly", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-safe-errors-"),
    );

    const missing = await runCli([
      "generate",
      "nonexistent",
      "--cwd",
      projectDir,
    ]);
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain(
      "nonexistent: environment file not found (nonexistent.env.ts)",
    );

    await writeFile(
      path.join(projectDir, "noconfig.env.ts"),
      "export const somethingElse = 42;\n",
    );
    const noConfig = await runCli(["check", "--cwd", projectDir]);
    expect(noConfig.exitCode).not.toBe(0);
    expect(noConfig.stderr).toContain(
      "noconfig: module must export 'config' (add 'export const config = makeConfig(...)')",
    );
  });

  test("supports flags before <command> and creates nonexistent --cwd directory for init", async () => {
    const repoRoot = await mkdtemp(
      path.join(tmpdir(), "genenvs-leading-flags-"),
    );
    const targetSubdir = path.join(repoRoot, "packages", "api");

    const dryInit = await runCli(["init", "--cwd", targetSubdir, "--dry-run"]);
    expect(dryInit.exitCode).toBe(0);
    expect(await pathExists(targetSubdir)).toBe(false);

    const realInit = await runCli(["--cwd", targetSubdir, "init"]);
    expect(realInit.exitCode).toBe(0);
    expect(
      await pathExists(path.join(targetSubdir, "envs", "base.env.ts")),
    ).toBe(true);

    const checkLeading = await runCli([
      "--cwd",
      path.join(targetSubdir, "envs"),
      "check",
    ]);
    expect(checkLeading.exitCode).toBe(0);
    expect(checkLeading.stdout).toContain("Checked 3 environments");

    const genLeading = await runCli([
      "--cwd",
      path.join(targetSubdir, "envs"),
      "--project",
      "default",
      "generate",
      "local",
      "--dry-run",
    ]);
    expect(genLeading.exitCode).toBe(0);
    expect(genLeading.stdout).toContain("DATABASE_PORT=5433");

    const emptyCwd = await runCli(["check", "--cwd", ""]);
    expect(emptyCwd.exitCode).not.toBe(0);
    expect(emptyCwd.stderr).toContain("--cwd requires a directory path");
  });

  test("generate hides module load traces and init --cwd prints caller-relative next steps", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-gen-safe-load-"),
    );
    await writeFile(
      path.join(projectDir, "broken.env.ts"),
      'throw new Error("top-secret-generate-error");\n',
    );
    const genBroken = await runCli(["generate", "broken", "--cwd", projectDir]);
    expect(genBroken.exitCode).not.toBe(0);
    expect(genBroken.stderr).toContain(
      "broken: environment module could not be loaded",
    );
    expect(genBroken.stderr).not.toContain("top-secret-generate-error");

    const repoRoot = await mkdtemp(path.join(tmpdir(), "genenvs-init-rel-"));
    const initNested = await runCli(
      ["init", "--cwd", "./packages/api"],
      repoRoot,
    );
    expect(initNested.exitCode).toBe(0);
    expect(initNested.stdout).toContain(
      "bunx genenvs check --cwd packages/api/envs",
    );
    expect(initNested.stdout).toContain(
      "bunx genenvs generate local --cwd packages/api/envs --out-dir .",
    );
    expect(initNested.stdout).not.toContain("   bunx genenvs check\n");
  });

  test("help and version skip cwd validation, --cwd . omits chdir log, and version rejects extra args", async () => {
    const helpNonexistent = await runCli([
      "help",
      "--cwd",
      "/nonexistent-dir-12345",
    ]);
    expect(helpNonexistent.exitCode).toBe(0);
    expect(helpNonexistent.stdout).toContain(
      "genenvs - Environment Configuration Generator",
    );

    const versionDot = await runCli(["version", "--cwd", "."]);
    expect(versionDot.exitCode).toBe(0);
    expect(versionDot.stdout).not.toContain("Changed working directory to:");

    const repoRoot = await mkdtemp(path.join(tmpdir(), "genenvs-cwd-dot-"));
    const init = await runCli(["init", "."], repoRoot);
    expect(init.exitCode).toBe(0);

    const checkDot = await runCli(["check", "--cwd", "."], repoRoot);
    expect(checkDot.exitCode).toBe(0);
    expect(checkDot.stdout).not.toContain("Changed working directory to:");

    const versionExtra = await runCli(["version", "extra"]);
    expect(versionExtra.exitCode).not.toBe(0);
    expect(versionExtra.stderr).toContain(
      "version command does not accept positional arguments",
    );
  });

  test("diff --disk redacts lowercase prefix, BOM, CR endings, and backtick trailing backslash; json-schema strips const/enum; secrets --verify infers sourceEnv", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-sec-hardening-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    const envVarName = "GENENVS_TEST_INFERRED_SECRET";
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, secretEnv, secretEnvVar, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: "string",
  pass: secretEnv("DB_PASS", "DB password"),
  inferred: type("string").configure({ secret: true }).default(secretEnvVar(${JSON.stringify(envVarName)})),
  literalSecret: type('"CONST_SECRET_VALUE"').configure({ secret: true }),
  enumSecret: type('"ENUM_A" | "ENUM_B"').configure({ secret: true }),
});
export const config = makeConfig(
  makeEnv(Schema, {
    host: "10.0.1.10",
    literalSecret: "CONST_SECRET_VALUE",
    enumSecret: "ENUM_A",
  }),
  { project: "api", file: ".env", dirs: ["."], prefix: "app", keys: [".host", ".pass", ".inferred"] },
);
`,
    );

    const diskPath = path.join(projectDir, ".env");
    await writeFile(
      diskPath,
      '\uFEFFAPP_PASS=`val\\\\`\rAPP_HOST="10.0.1.99"\rAPP_INFERRED="PLAINTEXT_SECRET"\r',
    );

    const diskDiff = await runCli(
      ["diff", "prod", "--disk", "--cwd", projectDir, "--no-env-comments"],
      projectDir,
      { DB_PASS: "REAL_PASS_123", [envVarName]: "REAL_INF_456" },
    );
    expect(diskDiff.exitCode).toBe(1);
    expect(diskDiff.stdout).not.toContain("val\\\\");
    expect(diskDiff.stdout).not.toContain("PLAINTEXT_SECRET");
    expect(diskDiff.stdout).not.toContain("REAL_PASS_123");
    expect(diskDiff.stdout).not.toContain("REAL_INF_456");
    expect(diskDiff.stdout).toContain('APP_PASS="[REDACTED]"');
    expect(diskDiff.stdout).toContain('APP_INFERRED="[REDACTED]"');

    const jsonSchema = await runCli([
      "docs",
      "prod",
      "--format",
      "json-schema",
      "--cwd",
      projectDir,
    ]);
    expect(jsonSchema.exitCode).toBe(0);
    expect(jsonSchema.stdout).not.toContain("CONST_SECRET_VALUE");
    expect(jsonSchema.stdout).not.toContain("ENUM_A");
    expect(jsonSchema.stdout).not.toContain("ENUM_B");

    const verifyUnset = await runCli(
      ["secrets", "prod", "--verify", "--cwd", projectDir],
      projectDir,
      { DB_PASS: "ok", [envVarName]: undefined },
    );
    expect(verifyUnset.exitCode).not.toBe(0);
    expect(verifyUnset.stdout).toContain(`✗ ${envVarName} (missing)`);
  });

  test("json-schema strips patternProperties secrets, env-example escapes sourceEnv, and leading option without command fails cleanly", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-pattern-json-schema-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: "string",
  "[/^SEC_/]": type('"ROOT_PATTERN_SECRET"').configure({ secret: true }),
  dyn: {
    "[/^API_/]": type('"NESTED_PATTERN_SECRET"').configure({ secret: true }),
  },
  custom: type("string").configure({ secret: true, sourceEnv: "BAD\\nINJECTED=1" }),
});
export const config = makeConfig(
  makeEnv(Schema, {
    host: "localhost",
    SEC_A: "ROOT_PATTERN_SECRET",
    dyn: { API_X: "NESTED_PATTERN_SECRET" },
    custom: "val",
  }),
  { project: "api", file: ".env", dirs: ["."], keys: [".host", ".custom"] },
);
`,
    );

    const jsonSchema = await runCli([
      "docs",
      "prod",
      "--format",
      "json-schema",
      "--cwd",
      projectDir,
    ]);
    expect(jsonSchema.exitCode).toBe(0);
    expect(jsonSchema.stdout).not.toContain("ROOT_PATTERN_SECRET");
    expect(jsonSchema.stdout).not.toContain("NESTED_PATTERN_SECRET");
    const parsedSchema = JSON.parse(jsonSchema.stdout) as {
      patternProperties?: Record<string, { writeOnly?: boolean }>;
      properties?: { host?: { writeOnly?: boolean } };
    };
    expect(parsedSchema.patternProperties?.["^SEC_"]?.writeOnly).toBe(true);
    expect(parsedSchema.properties?.host?.writeOnly).toBeUndefined();

    const envExample = await runCli([
      "docs",
      "prod",
      "--format",
      "env-example",
      "--cwd",
      projectDir,
    ]);
    expect(envExample.exitCode).toBe(0);
    expect(envExample.stdout).not.toContain("\nINJECTED=1");
    expect(envExample.stdout).toContain("# Secret (source: BAD INJECTED=1)");

    const noCommand = await runCli(["--cwd", projectDir]);
    expect(noCommand.exitCode).not.toBe(0);
    expect(noCommand.stderr).toContain("Missing command");

    const unknownLeading = await runCli(["--unknown-leading"]);
    expect(unknownLeading.exitCode).not.toBe(0);
    expect(unknownLeading.stderr).toContain(
      "Unknown option: --unknown-leading",
    );
  });

  test("explain redacts index/array paths, json-schema strips ancestor defaults, secrets lists non-env index rules, and diff --disk redacts removed secrets", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-deep-redaction-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: "string",
  bell: type("string").default("ok\\x07bell"),
  secretsByName: type({
    "[string]": type("string").configure({
      secret: true,
      sourceEnv: "INDEX_API_KEY",
      description: "Dynamic key",
    }),
  }),
  items: type({ password: type("string").configure({ secret: true }) }).array().default(() => [{ password: "LEAKED_ARRAY_DEF" }]),
  grouped: type({ pass: type("string").configure({ secret: true }) }).default(() => ({ pass: "LEAKED_OBJ_DEF" })),
});
export const config = makeConfig(
  makeEnv(Schema, {
    host: "10.0.1.10",
    secretsByName: { primary: "SUPER_SECRET_INDEX_VAL" },
    items: [{ password: "LEAKED_ARRAY_ELEM_VAL" }],
    grouped: { pass: "LEAKED_GROUPED_VAL" },
  }),
  { project: "api", file: "config.yaml", dirs: ["."], keys: [".host", ".secretsByName", ".items", ".grouped"] },
  { project: "envapp", file: ".env", dirs: ["."], keys: [".host", ".bell"] },
);
`,
    );

    const explainIndex = await runCli(
      ["explain", "prod", ".secretsByName.primary", "--cwd", projectDir],
      projectDir,
    );
    expect(explainIndex.exitCode).toBe(0);
    expect(explainIndex.stdout).not.toContain("SUPER_SECRET_INDEX_VAL");
    expect(explainIndex.stdout).toContain("Value:       [REDACTED]");
    expect(explainIndex.stdout).toContain("Secret:      yes");

    const explainArrayItem = await runCli(
      ["explain", "prod", ".items.0.password", "--cwd", projectDir],
      projectDir,
    );
    expect(explainArrayItem.exitCode).toBe(0);
    expect(explainArrayItem.stdout).not.toContain("LEAKED_ARRAY_ELEM_VAL");
    expect(explainArrayItem.stdout).toContain("Value:       [REDACTED]");
    expect(explainArrayItem.stdout).toContain("Secret:      yes");

    const explainArrayObj = await runCli(
      ["explain", "prod", ".items.0", "--cwd", projectDir],
      projectDir,
    );
    expect(explainArrayObj.exitCode).toBe(0);
    expect(explainArrayObj.stdout).not.toContain("LEAKED_ARRAY_ELEM_VAL");
    expect(explainArrayObj.stdout).toContain("Value:       [REDACTED]");

    const jsonSchema = await runCli([
      "docs",
      "prod",
      "--format",
      "json-schema",
      "--cwd",
      projectDir,
    ]);
    expect(jsonSchema.exitCode).toBe(0);
    expect(jsonSchema.stdout).not.toContain("LEAKED_ARRAY_DEF");
    expect(jsonSchema.stdout).not.toContain("LEAKED_OBJ_DEF");
    expect(jsonSchema.stdout).not.toContain("LEAKED_GROUPED_VAL");

    const envExample = await runCli([
      "docs",
      "prod",
      "--format",
      "env-example",
      "--project",
      "envapp",
      "--cwd",
      projectDir,
    ]);
    expect(envExample.exitCode).toBe(0);
    expect(envExample.stdout).toContain('BELL="ok\x07bell"');

    const yamlSecrets = await runCli([
      "secrets",
      "prod",
      "--project",
      "api",
      "--cwd",
      projectDir,
    ]);
    expect(yamlSecrets.exitCode).toBe(0);
    expect(yamlSecrets.stdout).toContain("INDEX_API_KEY");

    await writeFile(
      path.join(projectDir, ".env"),
      'HOST="10.0.1.10"\nOLD_DB_PASS="REMOVED_PLAINTEXT_SECRET"\n',
    );
    const diskDiff = await runCli([
      "diff",
      "prod",
      "--disk",
      "--project",
      "envapp",
      "--cwd",
      projectDir,
      "--no-env-comments",
    ]);
    expect(diskDiff.exitCode).toBe(1);
    expect(diskDiff.stdout).not.toContain("REMOVED_PLAINTEXT_SECRET");
    expect(diskDiff.stdout).toContain('-OLD_DB_PASS="[REDACTED]"');
  });

  test("json-schema redacts nested index/pattern secrets, disk diff redacts inline-comment/unclosed secrets, rebase rejects symlinks, and init quotes spaces", async () => {
    const projectDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-nested-index-jsonschema-"),
    );
    const packageUrl = pathToFileURL(CLI_ENTRY).href;
    await writeFile(
      path.join(projectDir, "prod.env.ts"),
      `
import { makeConfig, makeEnv, type } from ${JSON.stringify(packageUrl)};
const Schema = type({
  host: "string",
  services: {
    "[string]": {
      token: type("string").configure({ secret: true }).default("LEAKED_INDEX_NESTED_TOKEN"),
      publicHost: type("string").default("localhost"),
    },
  },
  "[/^svc_/]": {
    apiKey: type('"PATTERN_CONST_LEAK"').configure({ secret: true }),
  },
});
export const config = makeConfig(
  makeEnv(Schema, { host: "10.0.1.10", services: {} }),
  { project: "envapp", file: ".env", dirs: ["."], keys: [".host"] },
);
`,
    );

    const jsonSchema = await runCli([
      "docs",
      "prod",
      "--format",
      "json-schema",
      "--cwd",
      projectDir,
    ]);
    expect(jsonSchema.exitCode).toBe(0);
    expect(jsonSchema.stdout).not.toContain("LEAKED_INDEX_NESTED_TOKEN");
    expect(jsonSchema.stdout).not.toContain("PATTERN_CONST_LEAK");
    const parsedSchema = JSON.parse(jsonSchema.stdout) as {
      properties?: {
        services?: {
          additionalProperties?: {
            properties?: {
              token?: { writeOnly?: boolean };
              publicHost?: { default?: string; writeOnly?: boolean };
            };
          };
        };
      };
      patternProperties?: Record<
        string,
        { properties?: { apiKey?: { writeOnly?: boolean } } }
      >;
    };
    const svcPattern = parsedSchema.properties?.services?.additionalProperties;
    expect(svcPattern?.properties?.token?.writeOnly).toBe(true);
    expect(svcPattern?.properties?.publicHost?.default).toBe("localhost");
    expect(svcPattern?.properties?.publicHost?.writeOnly).toBeUndefined();
    expect(
      parsedSchema.patternProperties?.["^svc_"]?.properties?.apiKey?.writeOnly,
    ).toBe(true);

    await writeFile(
      path.join(projectDir, ".env"),
      [
        'HOST="10.0.1.10"',
        'CUSTOM_VAL="ghp_realtoken123456" # rotated',
        "STRIPE_VAL=sk_live_realtoken # stripe",
        'UNCLOSED_VAL="ghp_unclosed999999',
        'TAIL="ok"',
      ].join("\n"),
    );
    const diskDiff = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      projectDir,
      "--no-env-comments",
    ]);
    expect(diskDiff.exitCode).toBe(1);
    expect(diskDiff.stdout).not.toContain("ghp_realtoken123456");
    expect(diskDiff.stdout).not.toContain("sk_live_realtoken");
    expect(diskDiff.stdout).not.toContain("ghp_unclosed999999");

    const outsideDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-rebase-outside-"),
    );
    const linkRebase = path.join(projectDir, "rebase-link");
    await symlink(outsideDir, linkRebase);
    const badRebase = await runCli([
      "generate",
      "prod",
      "--cwd",
      projectDir,
      "--rebase",
      linkRebase,
      "--flat",
    ]);
    expect(badRebase.exitCode).not.toBe(0);
    expect(badRebase.stderr).toContain("symbolic link");

    const spacedRoot = await mkdtemp(
      path.join(tmpdir(), "genenvs-spaced-init-"),
    );
    const spacedInit = await runCli(["init", "my envs"], spacedRoot);
    expect(spacedInit.exitCode).toBe(0);
    expect(spacedInit.stdout).toContain('--cwd "my envs"');
  });

  test("handles cyclic $defs schemas, propagates index $defs secret subpaths, validates DNS label length, blocks stale YAML secrets on diff, rejects bogus flags with --help, and exits 1 on watch failure", async () => {
    const packageUrl = JSON.stringify(pathToFileURL(CLI_ENTRY).href);
    const cyclicDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-cyclic-audit-"),
    );
    await writeFile(
      path.join(cyclicDir, "prod.env.ts"),
      `import { makeConfig, makeEnv, type } from ${packageUrl};

const types = type.scope({
  Node: {
    token: [type("string").configure({ secret: true }), "=", "LEAKED_CYCLIC_TOKEN"],
    publicLabel: [type("string").describe("Public label"), "=", "node-pub"],
    "next?": "Node",
  },
  LeafConfig: {
    apiSecret: [type("string").configure({ secret: true }), "=", "LEAKED_DEF_SECRET"],
    endpoint: [type("string"), "=", "https://api.example.com"],
  },
  Root: {
    head: "Node",
    services: {
      "[string]": "LeafConfig",
    },
  },
});
const RootSchema = types.export().Root;

const env = makeEnv(RootSchema, {
  head: {
    publicLabel: "root-node",
  },
  services: {},
});
export const config = makeConfig(env, {
  file: "config.yaml",
  dirs: ["."],
  keys: [".head.publicLabel"],
});
`,
    );

    const schemaResult = await runCli(
      ["docs", "prod", "--format", "json-schema", "--cwd", cyclicDir],
      PACKAGE_DIR,
    );
    expect(schemaResult.exitCode).toBe(0);
    expect(schemaResult.stdout).not.toContain("LEAKED_CYCLIC_TOKEN");
    expect(schemaResult.stdout).not.toContain("LEAKED_DEF_SECRET");
    const parsed = JSON.parse(schemaResult.stdout) as {
      properties?: {
        services?: {
          additionalProperties?: {
            properties?: {
              apiSecret?: { writeOnly?: boolean; default?: unknown };
              endpoint?: { default?: string; writeOnly?: boolean };
            };
          };
        };
      };
      $defs?: {
        Node?: { properties?: { token?: { writeOnly?: boolean } } };
      };
    };
    expect(parsed.$defs?.Node?.properties?.token?.writeOnly).toBe(true);
    const serviceProps =
      parsed.properties?.services?.additionalProperties?.properties;
    expect(serviceProps?.apiSecret?.writeOnly).toBe(true);
    expect(serviceProps?.apiSecret?.default).toBeUndefined();
    expect(serviceProps?.endpoint?.default).toBe("https://api.example.com");

    await writeFile(
      path.join(cyclicDir, "config.yaml"),
      `head:\n  publicLabel: root-node\nlegacy:\n  dbPassword: "stale-yaml-secret-value"\n`,
    );
    const staleYamlDiff = await runCli(
      ["diff", "prod", "--disk", "--cwd", cyclicDir],
      PACKAGE_DIR,
    );
    expect(staleYamlDiff.exitCode).not.toBe(0);
    expect(staleYamlDiff.stdout).not.toContain("stale-yaml-secret-value");
    expect(staleYamlDiff.stderr).toContain("stale or unredacted secrets");

    const longLabelStore = "a".repeat(70);
    const badStore = await runCli([
      "kubernetes",
      "prod",
      "--only",
      "gitops",
      "--secret-store",
      longLabelStore,
      "--cwd",
      cyclicDir,
    ]);
    expect(badStore.exitCode).not.toBe(0);
    expect(badStore.stderr).toContain("invalid Kubernetes secret store");

    const bogusBeforeHelp = await runCli(["--bogus-flag", "--help"]);
    expect(bogusBeforeHelp.exitCode).not.toBe(0);
    expect(bogusBeforeHelp.stderr).toContain("Unknown option: --bogus-flag");

    const bogusAfterHelp = await runCli(["--help", "--bogus-flag"]);
    expect(bogusAfterHelp.exitCode).not.toBe(0);
    expect(bogusAfterHelp.stderr).toContain("Unknown option: --bogus-flag");

    const watchFail = await runCli([
      "generate",
      "nonexistent",
      "--watch",
      "--cwd",
      cyclicDir,
    ]);
    expect(watchFail.exitCode).toBe(1);
  });

  test("diff --disk prevents YAML flat-key shadowing, YAML array/inline secrets, .env camelCase and empty-first-line multiline secrets; rejects symlinked ancestor parents, extra --help/--version args, and prefixes generate errors", async () => {
    const packageUrl = JSON.stringify(pathToFileURL(CLI_ENTRY).href);
    const workDir = await mkdtemp(
      path.join(tmpdir(), "genenvs-diff-sym-audit-"),
    );

    const yamlProject = path.join(workDir, "yaml-proj");
    await mkdir(yamlProject, { recursive: true });
    await writeFile(
      path.join(yamlProject, "prod.env.ts"),
      `import { makeConfig, makeEnv, type } from ${packageUrl};
const Schema = type({
  service: { auth: "string" },
});
const env = makeEnv(Schema, { service: { auth: "oauth" } });
export const config = makeConfig(env, {
  file: "config.yaml",
  dirs: ["."],
  keys: [".service.auth"],
});
`,
    );

    await writeFile(
      path.join(yamlProject, "config.yaml"),
      [
        "service:",
        '  auth: "oauth"',
        "legacy:",
        '  auth: "PLAINTEXT_SHADOWED_YAML_SECRET"',
        "items:",
        '  - secret_key: "PLAINTEXT_ARRAY_YAML_SECRET"',
        '  - nested: { api_key: "PLAINTEXT_INLINE_YAML_SECRET" }',
      ].join("\n"),
    );
    const shadowedDiff = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      yamlProject,
    ]);
    expect(shadowedDiff.exitCode).not.toBe(0);
    expect(shadowedDiff.stdout).not.toContain("PLAINTEXT_SHADOWED_YAML_SECRET");
    expect(shadowedDiff.stdout).not.toContain("PLAINTEXT_ARRAY_YAML_SECRET");
    expect(shadowedDiff.stdout).not.toContain("PLAINTEXT_INLINE_YAML_SECRET");

    await writeFile(
      path.join(yamlProject, "config.yaml"),
      'service:\n  auth: "oauth"\nitems:\n  - secret_key: "PLAINTEXT_ARRAY_ONLY"\n',
    );
    const arrayDiff = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      yamlProject,
    ]);
    expect(arrayDiff.exitCode).not.toBe(0);
    expect(arrayDiff.stdout).not.toContain("PLAINTEXT_ARRAY_ONLY");

    await writeFile(
      path.join(yamlProject, "config.yaml"),
      'service:\n  auth: "oauth"\nitems:\n  - nested: { api_key: "PLAINTEXT_INLINE_ONLY" }\n',
    );
    const inlineDiff = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      yamlProject,
    ]);
    expect(inlineDiff.exitCode).not.toBe(0);
    expect(inlineDiff.stdout).not.toContain("PLAINTEXT_INLINE_ONLY");

    const envProject = path.join(workDir, "env-proj");
    await mkdir(envProject, { recursive: true });
    await writeFile(
      path.join(envProject, "prod.env.ts"),
      `import { makeConfig, makeEnv, secretEnv, type } from ${packageUrl};
const Schema = type({
  host: "string",
  realSecret: secretEnv("Real secret"),
});
const env = makeEnv(Schema, { host: "10.0.0.1", realSecret: "hidden-secret" });
export const config = makeConfig(env, {
  file: ".env",
  dirs: ["."],
  keys: [".host", ".realSecret"],
});
`,
    );

    const genErr = await runCli(
      ["generate", "prod", "--cwd", envProject],
      PACKAGE_DIR,
    );
    expect(genErr.exitCode).not.toBe(0);
    expect(genErr.stderr).toContain("Error: prod:");
    expect(genErr.stderr).toContain("explicit rendering policy");

    await writeFile(
      path.join(envProject, ".env"),
      [
        'HOST="10.0.0.1"',
        'dbPassword="PLAINTEXT_CAMEL_ENV_SECRET"',
        'MY_CERT="',
        "-----BEGIN RSA PRIVATE KEY-----",
        "SECRET_LINE_2_PAYLOAD",
        '-----END RSA PRIVATE KEY-----"',
        'AFTER="still-here"',
      ].join("\n"),
    );
    const envDiskDiff = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      envProject,
      "--no-env-comments",
    ]);
    expect(envDiskDiff.exitCode).toBe(1);
    expect(envDiskDiff.stdout).not.toContain("PLAINTEXT_CAMEL_ENV_SECRET");
    expect(envDiskDiff.stdout).not.toContain("BEGIN RSA PRIVATE KEY");
    expect(envDiskDiff.stdout).not.toContain("SECRET_LINE_2_PAYLOAD");
    expect(envDiskDiff.stdout).toContain('dbPassword="[REDACTED]"');
    expect(envDiskDiff.stdout).toContain('MY_CERT="[REDACTED]"');
    expect(envDiskDiff.stdout).toContain('AFTER="still-here"');

    const outsideTarget = path.join(workDir, "outside-target");
    await mkdir(outsideTarget, { recursive: true });
    const callerDir = path.join(workDir, "caller");
    await mkdir(callerDir, { recursive: true });
    await symlink(outsideTarget, path.join(callerDir, "linkdir"));
    await writeFile(
      path.join(callerDir, "seed.env"),
      "PORT=8080\nAPI_TOKEN=tok_secret_value\n",
    );

    const rebaseAncestor = await runCli(
      [
        "generate",
        "prod",
        "--cwd",
        yamlProject,
        "--rebase",
        "./linkdir/nonexistent-sub",
        "--flat",
      ],
      callerDir,
    );
    expect(rebaseAncestor.exitCode).not.toBe(0);
    expect(rebaseAncestor.stderr).toContain("symbolic link");

    const importCwdAncestor = await runCli(
      ["import", "./seed.env", "--cwd", "./linkdir/new-envs"],
      callerDir,
    );
    expect(importCwdAncestor.exitCode).not.toBe(0);
    expect(importCwdAncestor.stderr).toContain("symbolic link");

    const importExtractAncestor = await runCli(
      [
        "import",
        "./seed.env",
        "--cwd",
        "./real-envs",
        "--extract-secrets-yaml",
        "./linkdir/new-sub/secrets.yaml",
      ],
      callerDir,
    );
    expect(importExtractAncestor.exitCode).not.toBe(0);
    expect(importExtractAncestor.stderr).toContain("symbolic link");

    const helpExtra = await runCli(["--help", "init", "extra"]);
    expect(helpExtra.exitCode).not.toBe(0);
    expect(helpExtra.stderr).toContain("at most one argument");

    const versionExtra = await runCli(["--version", "extra"]);
    expect(versionExtra.exitCode).not.toBe(0);
    expect(versionExtra.stderr).toContain("does not accept positional");

    const helpCommandHelp = await runCli(["help", "generate", "--help"]);
    expect(helpCommandHelp.exitCode).toBe(0);
    expect(helpCommandHelp.stdout).toContain("generate <env-name>");
  });

  test("preserves arktype secret metadata across external arktype imports, catches TOML/JS inline/dotted/unclosed disk secrets, strips cyclic $ref default secrets, and rejects init under symlinked parents", async () => {
    const packageUrl = JSON.stringify(pathToFileURL(CLI_ENTRY).href);
    const workDir = await mkdtemp(path.join(tmpdir(), "genenvs-dual-arktype-"));

    const dualProject = path.join(workDir, "dual");
    await mkdir(dualProject, { recursive: true });
    await symlink(
      path.join(PACKAGE_DIR, "node_modules"),
      path.join(dualProject, "node_modules"),
    );
    await writeFile(
      path.join(dualProject, "prod.env.ts"),
      `import { scope, type } from "arktype";
import { makeConfig, makeEnv, secretEnv } from ${packageUrl};

const types = scope({
  Node: {
    name: "string",
    pass: secretEnv("Node secret"),
    next: ["Node", "=", () => ({ name: "child", pass: "LEAK_IN_CYCLIC_NEXT_DEFAULT" })],
  },
});
const Node = types.export().Node;
const Schema = type({
  direct: secretEnv("Direct secret"),
  tree: Node,
});
export const config = makeConfig(
  makeEnv(Schema, {
    direct: "DIRECT_SECRET_LEAK",
    tree: { name: "root", pass: "TREE_PASS_LEAK" },
  }),
  { file: ".env", dirs: ["."], keys: [".direct"] },
);
`,
    );

    const dualDry = await runCli([
      "generate",
      "prod",
      "--dry-run",
      "--cwd",
      dualProject,
    ]);
    expect(dualDry.exitCode).toBe(0);
    expect(dualDry.stdout).not.toContain("DIRECT_SECRET_LEAK");
    expect(dualDry.stdout).not.toContain("TREE_PASS_LEAK");
    expect(dualDry.stdout).toContain('DIRECT="[REDACTED]"');

    const dualSchema = await runCli([
      "docs",
      "prod",
      "--format",
      "json-schema",
      "--cwd",
      dualProject,
    ]);
    expect(dualSchema.exitCode).toBe(0);
    expect(dualSchema.stdout).not.toContain("LEAK_IN_CYCLIC_NEXT_DEFAULT");
    expect(dualSchema.stdout).not.toContain("DIRECT_SECRET_LEAK");
    const parsedDual = JSON.parse(dualSchema.stdout) as {
      properties?: { direct?: { writeOnly?: boolean } };
      $defs?: {
        Node?: {
          properties?: {
            pass?: { writeOnly?: boolean };
            next?: { default?: unknown };
          };
        };
      };
    };
    expect(parsedDual.properties?.direct?.writeOnly).toBe(true);
    expect(parsedDual.$defs?.Node?.properties?.pass?.writeOnly).toBe(true);
    expect(parsedDual.$defs?.Node?.properties?.next?.default).toBeUndefined();

    const structuredDir = path.join(workDir, "structured");
    await mkdir(structuredDir, { recursive: true });
    await writeFile(
      path.join(structuredDir, "toml.env.ts"),
      `import { makeConfig, makeEnv, type } from ${packageUrl};
const Schema = type({ app: "string" });
export const config = makeConfig(makeEnv(Schema, { app: "web" }), {
  file: "config.toml",
  dirs: ["."],
  keys: [".app"],
});
`,
    );
    await writeFile(
      path.join(structuredDir, "js.env.ts"),
      `import { makeConfig, makeEnv, type } from ${packageUrl};
const Schema = type({ app: "string" });
export const config = makeConfig(makeEnv(Schema, { app: "web" }), {
  file: "config.js",
  dirs: ["."],
  keys: [".app"],
});
`,
    );

    const tomlPayloads = [
      'app = "web"\ndb.api_key = "PLAINTEXT_DOTTED_TOML_SECRET"\n',
      'app = "web"\n"api key" = "PLAINTEXT_QUOTED_SPACE_SECRET"\n',
      'app = "web"\nurls = ["postgres://admin:supersecret@db.internal:5432/prod"]\n',
    ];
    for (const payload of tomlPayloads) {
      await writeFile(path.join(structuredDir, "config.toml"), payload);
      const res = await runCli([
        "diff",
        "toml",
        "--disk",
        "--cwd",
        structuredDir,
      ]);
      expect(res.exitCode).not.toBe(0);
      expect(res.stdout).not.toContain("PLAINTEXT_DOTTED_TOML_SECRET");
      expect(res.stdout).not.toContain("PLAINTEXT_QUOTED_SPACE_SECRET");
      expect(res.stdout).not.toContain("supersecret");
      expect(res.stderr).toContain("stale or unredacted secrets");
    }

    const jsPayloads = [
      'export default {\n  app: "web",\n  tokens: ["ghp_realtoken123456"],\n};\n',
      'export default {\n  app: "web",\n  "db-api-key": "PLAINTEXT_HYPHEN_JS",\n};\n',
      'export default {\n  app: "web",\n  apiKey: `line1\nPLAINTEXT_TPL_LINE2`,\n};\n',
    ];
    for (const payload of jsPayloads) {
      await writeFile(path.join(structuredDir, "config.js"), payload);
      const res = await runCli([
        "diff",
        "js",
        "--disk",
        "--cwd",
        structuredDir,
      ]);
      expect(res.exitCode).not.toBe(0);
      expect(res.stdout).not.toContain("ghp_realtoken123456");
      expect(res.stdout).not.toContain("PLAINTEXT_HYPHEN_JS");
      expect(res.stdout).not.toContain("PLAINTEXT_TPL_LINE2");
      expect(res.stderr).toContain("stale or unredacted secrets");
    }

    const outsideInit = path.join(workDir, "outside-init");
    await mkdir(outsideInit, { recursive: true });
    const callerInit = path.join(workDir, "caller-init");
    await mkdir(callerInit, { recursive: true });
    await symlink(outsideInit, path.join(callerInit, "sub"));

    const initSymlinkParent = await runCli(["init", "sub/envs"], callerInit);
    expect(initSymlinkParent.exitCode).not.toBe(0);
    expect(initSymlinkParent.stderr).toContain("symbolic link");

    await writeFile(
      path.join(structuredDir, "yaml.env.ts"),
      `import { makeConfig, makeEnv, type } from ${packageUrl};
const Schema = type({ app: "string" });
export const config = makeConfig(makeEnv(Schema, { app: "web" }), {
  file: "config.yaml",
  dirs: ["."],
  keys: [".app"],
});
`,
    );
    for (const payload of [
      'app: "web"\napi_key: ["PLAINTEXT_YAML_ARR_SECRET"]\n',
      'app: "web"\napi_key:\n  primary: "PLAINTEXT_YAML_NESTED_SECRET"\n',
      'app: "web"\nnote: |\n  -----BEGIN PRIVATE KEY-----\n  MII...secret\n',
    ]) {
      await writeFile(path.join(structuredDir, "config.yaml"), payload);
      const res = await runCli([
        "diff",
        "yaml",
        "--disk",
        "--cwd",
        structuredDir,
      ]);
      expect(res.exitCode).not.toBe(0);
      expect(res.stdout).not.toContain("PLAINTEXT_YAML");
      expect(res.stdout).not.toContain("BEGIN PRIVATE KEY");
      expect(res.stderr).toContain("stale or unredacted secrets");
    }

    await writeFile(
      path.join(structuredDir, "config.toml"),
      'app = "web"\napi_key = ["PLAINTEXT_TOML_ARR_SECRET"]\n',
    );
    const tomlArr = await runCli([
      "diff",
      "toml",
      "--disk",
      "--cwd",
      structuredDir,
    ]);
    expect(tomlArr.exitCode).not.toBe(0);
    expect(tomlArr.stdout).not.toContain("PLAINTEXT_TOML_ARR_SECRET");
    expect(tomlArr.stderr).toContain("stale or unredacted secrets");

    await writeFile(
      path.join(structuredDir, "config.js"),
      'export default {\n  app: "web",\n  apiKey: ["PLAINTEXT_JS_ARR_SECRET"],\n};\n',
    );
    const jsArr = await runCli([
      "diff",
      "js",
      "--disk",
      "--cwd",
      structuredDir,
    ]);
    expect(jsArr.exitCode).not.toBe(0);
    expect(jsArr.stdout).not.toContain("PLAINTEXT_JS_ARR_SECRET");
    expect(jsArr.stderr).toContain("stale or unredacted secrets");

    const envNonIdent = path.join(workDir, "env-nonident");
    await mkdir(envNonIdent, { recursive: true });
    await writeFile(
      path.join(envNonIdent, "prod.env.ts"),
      `import { makeConfig, makeEnv, type } from ${packageUrl};
const Schema = type({ host: "string" });
export const config = makeConfig(makeEnv(Schema, { host: "localhost" }), {
  file: ".env",
  dirs: ["."],
  keys: [".host"],
});
`,
    );
    await writeFile(
      path.join(envNonIdent, ".env"),
      [
        'HOST="localhost"',
        "api-key=PLAINTEXT_HYPHEN_ENV",
        "db.password=PLAINTEXT_DOTTED_ENV",
        'ESCAPED_BS="line\\\\nnot_newline"',
      ].join("\n"),
    );
    const nonIdentDiff = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      envNonIdent,
      "--no-env-comments",
    ]);
    expect(nonIdentDiff.exitCode).toBe(1);
    expect(nonIdentDiff.stdout).not.toContain("PLAINTEXT_HYPHEN_ENV");
    expect(nonIdentDiff.stdout).not.toContain("PLAINTEXT_DOTTED_ENV");
    expect(nonIdentDiff.stdout).toContain('api-key="[REDACTED]"');
    expect(nonIdentDiff.stdout).toContain('db.password="[REDACTED]"');

    const helpDryRun = await runCli(["--help", "--dry-run"]);
    expect(helpDryRun.exitCode).not.toBe(0);
    expect(helpDryRun.stderr).toContain("--dry-run can only be used with");

    const versionDryRun = await runCli(["--version", "--dry-run"]);
    expect(versionDryRun.exitCode).not.toBe(0);
    expect(versionDryRun.stderr).toContain("--dry-run can only be used with");

    const checkHelpDryRun = await runCli(["check", "--help", "--dry-run"]);
    expect(checkHelpDryRun.exitCode).not.toBe(0);
    expect(checkHelpDryRun.stderr).toContain("--dry-run can only be used with");

    const listHelpProject = await runCli([
      "list",
      "--help",
      "--project",
      "foo",
    ]);
    expect(listHelpProject.exitCode).not.toBe(0);
    expect(listHelpProject.stderr).toContain("--project cannot be used with");

    const generateHelpFlat = await runCli(["generate", "--help", "--flat"]);
    expect(generateHelpFlat.exitCode).not.toBe(0);
    expect(generateHelpFlat.stderr).toContain("--flat can only be used with");

    const generateArgHelp = await runCli(["generate", "local", "--help"]);
    expect(generateArgHelp.exitCode).toBe(0);
    expect(generateArgHelp.stdout).toContain("genenvs generate <env-name>");

    await writeFile(
      path.join(structuredDir, "config.toml"),
      'app = "web"\n[api_key]\nprimary = "PLAINTEXT_TOML_SECTION_SECRET"\n',
    );
    const tomlSection = await runCli([
      "diff",
      "toml",
      "--disk",
      "--cwd",
      structuredDir,
    ]);
    expect(tomlSection.exitCode).not.toBe(0);
    expect(tomlSection.stdout).not.toContain("PLAINTEXT_TOML_SECTION_SECRET");
    expect(tomlSection.stderr).toContain("stale or unredacted secrets");

    await writeFile(
      path.join(structuredDir, "config.yaml"),
      'app: "web"\napi key: "PLAINTEXT_YAML_SPACED_KEY"\n',
    );
    const yamlSpaced = await runCli([
      "diff",
      "yaml",
      "--disk",
      "--cwd",
      structuredDir,
    ]);
    expect(yamlSpaced.exitCode).not.toBe(0);
    expect(yamlSpaced.stdout).not.toContain("PLAINTEXT_YAML_SPACED_KEY");
    expect(yamlSpaced.stderr).toContain("stale or unredacted secrets");

    await writeFile(
      path.join(envNonIdent, ".env"),
      [
        'HOST="ghp_pastedtoken123456"',
        '"API_KEY"=PLAINTEXT_QUOTED_ENV_KEY',
        "1_SECRET=PLAINTEXT_DIGIT_ENV_KEY",
      ].join("\n"),
    );
    const publicSecretDiff = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      envNonIdent,
      "--no-env-comments",
    ]);
    expect(publicSecretDiff.exitCode).toBe(1);
    expect(publicSecretDiff.stdout).not.toContain("ghp_pastedtoken123456");
    expect(publicSecretDiff.stdout).not.toContain("PLAINTEXT_QUOTED_ENV_KEY");
    expect(publicSecretDiff.stdout).not.toContain("PLAINTEXT_DIGIT_ENV_KEY");
    expect(publicSecretDiff.stdout).toContain('HOST="[REDACTED]"');
    expect(publicSecretDiff.stdout).toContain('"API_KEY"="[REDACTED]"');
    expect(publicSecretDiff.stdout).toContain('1_SECRET="[REDACTED]"');

    const unionCycleDir = path.join(workDir, "union-cycle");
    await mkdir(unionCycleDir, { recursive: true });
    await symlink(
      path.join(PACKAGE_DIR, "node_modules"),
      path.join(unionCycleDir, "node_modules"),
    );
    await writeFile(
      path.join(unionCycleDir, "prod.env.ts"),
      `import { scope, type } from "arktype";
import { makeConfig, makeEnv, secretEnv } from ${packageUrl};

const types = scope({
  Node: {
    name: "string",
    pass: secretEnv("Node pass"),
    next: ["Node | null", "=", () => ({ name: "child", pass: "LEAK_IN_CYCLIC_UNION_DEFAULT" })],
  },
});
const Schema = type({ tree: types.export().Node });
export const config = makeConfig(
  makeEnv(Schema, { tree: { name: "root", pass: "ROOT_PASS_LEAK" } }),
  { file: ".env", dirs: ["."], keys: [".tree.name"] },
);
`,
    );
    const unionSchema = await runCli([
      "docs",
      "prod",
      "--format",
      "json-schema",
      "--cwd",
      unionCycleDir,
    ]);
    expect(unionSchema.exitCode).toBe(0);
    expect(unionSchema.stdout).not.toContain("LEAK_IN_CYCLIC_UNION_DEFAULT");
    expect(unionSchema.stdout).not.toContain("ROOT_PASS_LEAK");

    await writeFile(
      path.join(structuredDir, "config.yaml"),
      'pub:\n  host: "pub.internal"\n  "api:key": "LEAK_COLON_YAML"\n',
    );
    const yamlColon = await runCli([
      "diff",
      "yaml",
      "--disk",
      "--cwd",
      structuredDir,
    ]);
    expect(yamlColon.exitCode).not.toBe(0);
    expect(yamlColon.stdout).not.toContain("LEAK_COLON_YAML");
    expect(yamlColon.stderr).toContain("stale or unredacted secrets");

    await writeFile(
      path.join(structuredDir, "config.toml"),
      'app = "web"\n[db."api/key"]\nval = "LEAK_SLASH_TOML"\n',
    );
    const tomlSlash = await runCli([
      "diff",
      "toml",
      "--disk",
      "--cwd",
      structuredDir,
    ]);
    expect(tomlSlash.exitCode).not.toBe(0);
    expect(tomlSlash.stdout).not.toContain("LEAK_SLASH_TOML");
    expect(tomlSlash.stderr).toContain("stale or unredacted secrets");

    const helpWithMissingSecretFile = await runCli([
      "generate",
      "local",
      "--secrets-yaml",
      "/nonexistent/missing-secrets.yaml",
      "--help",
    ]);
    expect(helpWithMissingSecretFile.exitCode).toBe(0);
    expect(helpWithMissingSecretFile.stdout).toContain(
      "genenvs generate <env-name>",
    );

    const helpTrailingArgs = await runCli(["generate", "--help", "a", "b"]);
    expect(helpTrailingArgs.exitCode).not.toBe(0);
    expect(helpTrailingArgs.stderr).toContain("at most one argument");

    await writeFile(
      path.join(structuredDir, "config.toml"),
      'app = "web"\ndb."api/key" = "PLAINTEXT_DOTTED_MIXED_SECRET"\n',
    );
    const tomlMixed = await runCli([
      "diff",
      "toml",
      "--disk",
      "--cwd",
      structuredDir,
    ]);
    expect(tomlMixed.exitCode).not.toBe(0);
    expect(tomlMixed.stdout).not.toContain("PLAINTEXT_DOTTED_MIXED_SECRET");
    expect(tomlMixed.stderr).toContain("stale or unredacted secrets");

    await writeFile(
      path.join(envNonIdent, ".env"),
      ['HOST="prefix\\nghp_realtoken123456"', 'OTHER="ok"'].join("\n"),
    );
    const escapedNewlineDiff = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      envNonIdent,
      "--no-env-comments",
    ]);
    expect(escapedNewlineDiff.exitCode).toBe(1);
    expect(escapedNewlineDiff.stdout).not.toContain("ghp_realtoken123456");
    expect(escapedNewlineDiff.stdout).toContain('HOST="[REDACTED]"');

    const importEscapedDir = path.join(workDir, "import-escaped");
    await mkdir(importEscapedDir, { recursive: true });
    await writeFile(
      path.join(importEscapedDir, ".env"),
      ['NOTE="line1\\nghp_realtoken123456"', "PORT=3000"].join("\n"),
    );
    const importEscaped = await runCli(
      ["import", ".env", "--dry-run"],
      importEscapedDir,
    );
    expect(importEscaped.exitCode).toBe(0);
    expect(importEscaped.stdout).not.toContain("ghp_realtoken123456");
    expect(importEscaped.stdout).toContain('secretEnv("NOTE")');

    await writeFile(
      path.join(envNonIdent, ".env"),
      ['HOST="Bearer ghp_1234567890abcdef"', 'OTHER="ok"'].join("\n"),
    );
    const bearerDiff = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      envNonIdent,
      "--no-env-comments",
    ]);
    expect(bearerDiff.exitCode).toBe(1);
    expect(bearerDiff.stdout).not.toContain("ghp_1234567890abcdef");
    expect(bearerDiff.stdout).toContain('HOST="[REDACTED]"');

    await writeFile(
      path.join(importEscapedDir, ".env"),
      ['EXTRA_HEADER="Bearer ghp_1234567890abcdef"', "PORT=3000"].join("\n"),
    );
    const importBearer = await runCli(
      ["import", ".env", "--dry-run"],
      importEscapedDir,
    );
    expect(importBearer.exitCode).toBe(0);
    expect(importBearer.stdout).not.toContain("ghp_1234567890abcdef");
    expect(importBearer.stdout).toContain('secretEnv("EXTRA_HEADER")');

    const cyclicRuntimeDir = path.join(workDir, "cyclic-runtime");
    await mkdir(cyclicRuntimeDir, { recursive: true });
    await symlink(
      path.join(PACKAGE_DIR, "node_modules"),
      path.join(cyclicRuntimeDir, "node_modules"),
    );
    await writeFile(
      path.join(cyclicRuntimeDir, "prod.env.ts"),
      `import { scope } from "arktype";
import { makeConfig, makeEnv, secretEnv } from ${packageUrl};

const types = scope({
  Node: {
    name: "string",
    secret: secretEnv("NODE_SECRET"),
    "next?": "Node | null",
  },
});
const Schema = types.export().Node;
const env = makeEnv(Schema, { name: "root", next: { name: "child" } });
export const config = makeConfig(env, {
  file: ".env",
  dirs: ["."],
  keys: [".name", ".secret", ".next"],
});
`,
    );
    const cyclicSecretEnv = { NODE_SECRET: "TOP_SECRET_VALUE_123" };
    const cyclicDry = await runCli(
      ["generate", "prod", "--dry-run", "--cwd", cyclicRuntimeDir],
      PACKAGE_DIR,
      cyclicSecretEnv,
    );
    expect(cyclicDry.exitCode).toBe(0);
    expect(cyclicDry.stdout).not.toContain("TOP_SECRET_VALUE_123");
    expect(cyclicDry.stdout).toContain('NEXT_SECRET="[REDACTED]"');

    const cyclicManifest = await runCli(
      ["manifest", "prod", "--cwd", cyclicRuntimeDir],
      PACKAGE_DIR,
      cyclicSecretEnv,
    );
    expect(cyclicManifest.exitCode).toBe(0);
    expect(cyclicManifest.stdout).not.toContain("TOP_SECRET_VALUE_123");

    const cyclicK8s = await runCli(
      ["kubernetes", "prod", "--only", "gitops", "--cwd", cyclicRuntimeDir],
      PACKAGE_DIR,
      cyclicSecretEnv,
    );
    expect(cyclicK8s.exitCode).toBe(0);
    expect(cyclicK8s.stdout).not.toContain("TOP_SECRET_VALUE_123");
    expect(cyclicK8s.stdout).toContain("NEXT_SECRET");

    const cyclicExplain = await runCli(
      ["explain", "prod", "next.secret", "--cwd", cyclicRuntimeDir],
      PACKAGE_DIR,
      cyclicSecretEnv,
    );
    expect(cyclicExplain.exitCode).toBe(0);
    expect(cyclicExplain.stdout).not.toContain("TOP_SECRET_VALUE_123");
    expect(cyclicExplain.stdout).toMatch(/Secret:\s+yes/);

    const cyclicDocs = await runCli(
      ["docs", "prod", "--cwd", cyclicRuntimeDir],
      PACKAGE_DIR,
      cyclicSecretEnv,
    );
    expect(cyclicDocs.exitCode).toBe(0);
    expect(cyclicDocs.stdout).not.toContain("TOP_SECRET_VALUE_123");

    const arrRecDir = path.join(workDir, "arr-rec");
    await mkdir(arrRecDir, { recursive: true });
    await symlink(
      path.join(PACKAGE_DIR, "node_modules"),
      path.join(arrRecDir, "node_modules"),
    );
    await writeFile(
      path.join(arrRecDir, "prod.env.ts"),
      `import { type } from "arktype";
import { makeConfig, makeEnv } from ${packageUrl};

const Schema = type({
  arr: type({
    id: "string",
    creds: {
      "[string]": type("string").configure({
        secret: true,
        sourceEnv: "ARR_REC_SEC",
      }),
    },
  }).array(),
});
const env = makeEnv(Schema, {
  arr: [{ id: "1", creds: { token: "ARR_REC_PLAINTEXT_LEAK" } }],
});
export const config = makeConfig(env, {
  file: ".env",
  dirs: ["."],
  keys: [".arr"],
});
`,
    );

    const arrDry = await runCli([
      "generate",
      "prod",
      "--dry-run",
      "--cwd",
      arrRecDir,
    ]);
    expect(arrDry.exitCode).toBe(0);
    expect(arrDry.stdout).not.toContain("ARR_REC_PLAINTEXT_LEAK");
    expect(arrDry.stdout).toContain(
      `ARR='[{"id":"1","creds":{"token":"[REDACTED]"}}]'`,
    );

    const arrManifest = await runCli(["manifest", "prod", "--cwd", arrRecDir]);
    expect(arrManifest.exitCode).toBe(0);
    expect(arrManifest.stdout).not.toContain("ARR_REC_PLAINTEXT_LEAK");

    const arrSecrets = await runCli(["secrets", "prod", "--cwd", arrRecDir]);
    expect(arrSecrets.exitCode).toBe(0);
    expect(arrSecrets.stdout).toContain("ARR");
    expect(arrSecrets.stdout).not.toContain("No secret fields defined");

    const execHelpDash = await runCli(["exec", "--help", "--", "ls"]);
    expect(execHelpDash.exitCode).not.toBe(0);
    expect(execHelpDash.stderr).toContain("at most one argument");

    await writeFile(
      path.join(structuredDir, "ts.env.ts"),
      `import { makeConfig, makeEnv, type } from ${packageUrl};
const Schema = type({ app: "string" });
export const config = makeConfig(makeEnv(Schema, { app: "web" }), {
  file: "config.ts",
  dirs: ["."],
  keys: [".app"],
});
`,
    );
    await writeFile(
      path.join(structuredDir, "config.ts"),
      'export default {\n  app: "web",\n  /* TODO */ apiKey: "leaked-secret-value",\n};\n',
    );
    const tsBlockComment = await runCli([
      "diff",
      "ts",
      "--disk",
      "--cwd",
      structuredDir,
    ]);
    expect(tsBlockComment.exitCode).not.toBe(0);
    expect(tsBlockComment.stdout).not.toContain("leaked-secret-value");
    expect(tsBlockComment.stderr).toContain("stale or unredacted secrets");

    const unionEmptyRecDir = path.join(workDir, "union-empty-rec");
    await mkdir(unionEmptyRecDir, { recursive: true });
    await symlink(
      path.join(PACKAGE_DIR, "node_modules"),
      path.join(unionEmptyRecDir, "node_modules"),
    );
    await writeFile(
      path.join(unionEmptyRecDir, "sec.env.ts"),
      `import { type } from "arktype";
import { makeConfig, makeEnv, secretEnv } from ${packageUrl};

const Schema = type({
  auth: type({ mode: '"none"' }).or({
    mode: '"token"',
    token: secretEnv("INACTIVE_UNION_TOK"),
  }),
  services: {
    "[string]": type("string").configure({
      secret: true,
      sourceEnv: "EMPTY_REC_SECRET",
    }),
  },
});
const env = makeEnv(Schema, { auth: { mode: "none" }, services: {} });
export const config = makeConfig(env, {
  project: "yamlapp",
  file: "out.yaml",
  dirs: ["."],
  keys: [".auth", ".services"],
});
`,
    );
    const verifyInactive = await runCli([
      "secrets",
      "sec",
      "--project",
      "yamlapp",
      "--verify",
      "--cwd",
      unionEmptyRecDir,
    ]);
    expect(verifyInactive.exitCode).toBe(0);
    expect(verifyInactive.stdout).toContain("No secret fields defined");

    const inlineSecretNoSourceDir = path.join(workDir, "inline-no-source");
    await mkdir(inlineSecretNoSourceDir, { recursive: true });
    await symlink(
      path.join(PACKAGE_DIR, "node_modules"),
      path.join(inlineSecretNoSourceDir, "node_modules"),
    );
    await writeFile(
      path.join(inlineSecretNoSourceDir, "prod.env.ts"),
      `import { type } from "arktype";
import { makeConfig, makeEnv } from ${packageUrl};

const Schema = type({
  secretField: type("string").configure({ secret: true }),
});
const env = makeEnv(Schema, {
  secretField: "1234567890123456789012345678LEAKED_SECRET_TAIL",
});
export const config = makeConfig(env, {
  project: "yamlapp",
  file: "out.yaml",
  dirs: ["."],
  keys: [".secretField"],
});
`,
    );
    const inlineSecretsList = await runCli([
      "secrets",
      "prod",
      "--cwd",
      inlineSecretNoSourceDir,
    ]);
    expect(inlineSecretsList.exitCode).toBe(0);
    expect(inlineSecretsList.stdout).not.toContain("LEAKED_SECRET_TAIL");
    expect(inlineSecretsList.stdout).toContain("secretField");

    const inlineSecretsVerify = await runCli([
      "secrets",
      "prod",
      "--verify",
      "--cwd",
      inlineSecretNoSourceDir,
    ]);
    expect(inlineSecretsVerify.exitCode).toBe(0);
    expect(inlineSecretsVerify.stdout).not.toContain("LEAKED_SECRET_TAIL");
    expect(inlineSecretsVerify.stdout).toContain(
      "- secretField (inline secret without sourceEnv)",
    );

    await writeFile(
      path.join(structuredDir, "config.ts"),
      'export default {\n  app: "web",\n  /* multi-line block\n*/ apiKey: "PLAINTEXT_AFTER_BLOCK_END",\n};\n',
    );
    const multilineBlockDiff = await runCli([
      "diff",
      "ts",
      "--disk",
      "--cwd",
      structuredDir,
    ]);
    expect(multilineBlockDiff.exitCode).not.toBe(0);
    expect(multilineBlockDiff.stdout).not.toContain(
      "PLAINTEXT_AFTER_BLOCK_END",
    );
    expect(multilineBlockDiff.stderr).toContain("stale or unredacted secrets");

    await writeFile(
      path.join(structuredDir, "config.yaml"),
      'app: "web"\nnote: |\n  # ghp_hiddenincommentline123\n',
    );
    const yamlHashTokenDiff = await runCli([
      "diff",
      "yaml",
      "--disk",
      "--cwd",
      structuredDir,
    ]);
    expect(yamlHashTokenDiff.exitCode).not.toBe(0);
    expect(yamlHashTokenDiff.stdout).not.toContain(
      "ghp_hiddenincommentline123",
    );
    expect(yamlHashTokenDiff.stderr).toContain("stale or unredacted secrets");

    await writeFile(
      path.join(envNonIdent, ".env"),
      [
        'HOST="localhost"',
        "# DB_PASS=mysecret123",
        "# API_TOKEN=ghp_1234567890abcdef",
        "# ghp_standalonecomment999",
      ].join("\n"),
    );
    const commentedEnvDiff = await runCli([
      "diff",
      "prod",
      "--disk",
      "--cwd",
      envNonIdent,
      "--no-env-comments",
    ]);
    expect(commentedEnvDiff.exitCode).toBe(1);
    expect(commentedEnvDiff.stdout).not.toContain("mysecret123");
    expect(commentedEnvDiff.stdout).not.toContain("ghp_1234567890abcdef");
    expect(commentedEnvDiff.stdout).not.toContain("ghp_standalonecomment999");
    expect(commentedEnvDiff.stdout).toContain('# DB_PASS="[REDACTED]"');
    expect(commentedEnvDiff.stdout).toContain('# API_TOKEN="[REDACTED]"');

    await writeFile(
      path.join(structuredDir, "config.yaml"),
      'app: "web"\nscript: |\n  # API_KEY=my-plain-secret\n',
    );
    const yamlScalarHash = await runCli([
      "diff",
      "yaml",
      "--disk",
      "--cwd",
      structuredDir,
    ]);
    expect(yamlScalarHash.exitCode).not.toBe(0);
    expect(yamlScalarHash.stdout).not.toContain("my-plain-secret");
    expect(yamlScalarHash.stderr).toContain("stale or unredacted secrets");

    await writeFile(
      path.join(structuredDir, "config.ts"),
      'export default {\n  app: "web",\n  note: `hello\n  /*\n  apiKey: "my-plain-ts-secret"\n  */`,\n};\n',
    );
    const tsTemplateBlock = await runCli([
      "diff",
      "ts",
      "--disk",
      "--cwd",
      structuredDir,
    ]);
    expect(tsTemplateBlock.exitCode).not.toBe(0);
    expect(tsTemplateBlock.stdout).not.toContain("my-plain-ts-secret");
    expect(tsTemplateBlock.stderr).toContain("stale or unredacted secrets");
  }, 15000);

  test("docs --format json-schema sanitizes mutually recursive scope schemas without leaking defaults", async () => {
    const dir = await mkdtemp(
      path.join(tmpdir(), "genenvs-cli-scope-jsonschema-"),
    );
    await writeFile(
      path.join(dir, "prod.env.ts"),
      [
        'import { scope, type } from "arktype";',
        'import { makeConfig, makeEnv, secretEnv } from "@atoc/genenvs";',
        "const MutualScope = scope({",
        '  A: { b: "B" },',
        "  B: {",
        '    pass: secretEnv("DB_PASS"),',
        '    litSecret: type("string").configure({ secret: true }).default("literal-secret"),',
        '    dyn: { "[/^API_/]": type("string").configure({ secret: true }) },',
        '    "a?": "A",',
        "  },",
        "});",
        'const WrappedSchema = type({ svc: MutualScope.type("A") });',
        "export const config = makeConfig(",
        "  makeEnv(WrappedSchema, { svc: { b: { dyn: {} } } } as never),",
        '  { file: ".env", dirs: ["."], keys: [".svc"] },',
        ");",
      ].join("\n"),
    );
    await writeFile(
      path.join(dir, "direct.env.ts"),
      [
        'import { scope, type } from "arktype";',
        'import { makeConfig, makeEnv, secretEnv } from "@atoc/genenvs";',
        "const MutualScope = scope({",
        '  A: { b: "B" },',
        "  B: {",
        '    pass: secretEnv("DB_PASS"),',
        '    litSecret: type("string").configure({ secret: true }).default("literal-secret"),',
        '    "a?": "A",',
        "  },",
        "});",
        "const DirectSchema = MutualScope.export().A;",
        "export const config = makeConfig(",
        "  makeEnv(DirectSchema, { b: {} } as never),",
        '  { file: ".env", dirs: ["."], keys: [".b"] },',
        ");",
      ].join("\n"),
    );

    const wrapped = await runCli(
      ["docs", "prod", "--format", "json-schema", "--cwd", dir],
      dir,
      { DB_PASS: "TOP_SECRET_CREDENTIAL_123" },
    );
    expect(wrapped.exitCode).toBe(0);
    expect(wrapped.stdout).not.toContain("TOP_SECRET_CREDENTIAL_123");
    expect(wrapped.stdout).not.toContain("literal-secret");
    const wrappedSchema = JSON.parse(wrapped.stdout) as {
      $defs?: {
        B?: {
          properties?: {
            pass?: {
              writeOnly?: boolean;
              "x-source-env"?: string;
              default?: unknown;
            };
            litSecret?: { writeOnly?: boolean; default?: unknown };
            dyn?: {
              patternProperties?: Record<string, { writeOnly?: boolean }>;
            };
          };
        };
      };
    };
    expect(wrappedSchema.$defs?.B?.properties?.pass?.writeOnly).toBe(true);
    expect(wrappedSchema.$defs?.B?.properties?.pass?.["x-source-env"]).toBe(
      "DB_PASS",
    );
    expect(wrappedSchema.$defs?.B?.properties?.pass?.default).toBeUndefined();
    expect(wrappedSchema.$defs?.B?.properties?.litSecret?.writeOnly).toBe(true);
    expect(
      wrappedSchema.$defs?.B?.properties?.litSecret?.default,
    ).toBeUndefined();
    expect(
      wrappedSchema.$defs?.B?.properties?.dyn?.patternProperties?.["^API_"]
        ?.writeOnly,
    ).toBe(true);

    const direct = await runCli(
      ["docs", "direct", "--format", "json-schema", "--cwd", dir],
      dir,
      { DB_PASS: "TOP_SECRET_CREDENTIAL_123" },
    );
    expect(direct.exitCode).toBe(0);
    expect(direct.stdout).not.toContain("TOP_SECRET_CREDENTIAL_123");
    expect(direct.stdout).not.toContain("literal-secret");
    const directSchema = JSON.parse(direct.stdout) as {
      $defs?: {
        B?: {
          properties?: {
            pass?: {
              writeOnly?: boolean;
              "x-source-env"?: string;
              default?: unknown;
            };
            litSecret?: { writeOnly?: boolean; default?: unknown };
          };
        };
      };
    };
    expect(directSchema.$defs?.B?.properties?.pass?.writeOnly).toBe(true);
    expect(directSchema.$defs?.B?.properties?.pass?.["x-source-env"]).toBe(
      "DB_PASS",
    );
    expect(directSchema.$defs?.B?.properties?.pass?.default).toBeUndefined();
    expect(directSchema.$defs?.B?.properties?.litSecret?.writeOnly).toBe(true);
    expect(
      directSchema.$defs?.B?.properties?.litSecret?.default,
    ).toBeUndefined();
  });

  test("docs --format json-schema sanitizes nested index-signature secrets and morph.out index secrets", async () => {
    const dir = await mkdtemp(
      path.join(tmpdir(), "genenvs-cli-nested-index-jsonschema-"),
    );
    await writeFile(
      path.join(dir, "prod.env.ts"),
      [
        'import { type } from "arktype";',
        'import { makeConfig, makeEnv } from "@atoc/genenvs";',
        "const Schema = type({",
        "  dyn: {",
        '    "[/^OBJ_/]": {',
        '      pub: type("string").default("ok"),',
        "      nested: {",
        '        "[/^INNER_/]": type("\'INNER_SECRET\'").configure({ secret: true }),',
        "      },",
        "    },",
        "  },",
        "  morphOutSecret: {",
        '    "[string]": type("string").pipe((s) => s.trim(), type("string").configure({ secret: true })),',
        "  },",
        "});",
        "export const config = makeConfig(",
        "  makeEnv(Schema, { dyn: {}, morphOutSecret: {} }),",
        '  { file: "config.yaml", dirs: ["."], keys: [".dyn", ".morphOutSecret"] },',
        ");",
      ].join("\n"),
    );

    const res = await runCli(
      ["docs", "prod", "--format", "json-schema", "--cwd", dir],
      dir,
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toContain("INNER_SECRET");
    const parsed = JSON.parse(res.stdout) as {
      properties?: {
        dyn?: {
          patternProperties?: Record<
            string,
            {
              properties?: {
                pub?: { default?: string; writeOnly?: boolean };
                nested?: {
                  patternProperties?: Record<
                    string,
                    { const?: string; writeOnly?: boolean }
                  >;
                };
              };
            }
          >;
        };
        morphOutSecret?: {
          additionalProperties?: { writeOnly?: boolean };
        };
      };
    };
    const objSchema = parsed.properties?.dyn?.patternProperties?.["^OBJ_"];
    expect(objSchema?.properties?.pub?.default).toBe("ok");
    expect(objSchema?.properties?.pub?.writeOnly).toBeUndefined();
    const innerSchema =
      objSchema?.properties?.nested?.patternProperties?.["^INNER_"];
    expect(innerSchema?.writeOnly).toBe(true);
    expect(innerSchema?.const).toBeUndefined();
    expect(
      parsed.properties?.morphOutSecret?.additionalProperties?.writeOnly,
    ).toBe(true);
  });

  test("docs --format json-schema sanitizes refined and union string index signatures", async () => {
    const dir = await mkdtemp(
      path.join(tmpdir(), "genenvs-cli-refined-index-jsonschema-"),
    );
    await writeFile(
      path.join(dir, "prod.env.ts"),
      [
        'import { type } from "arktype";',
        'import { makeConfig, makeEnv, secretEnv } from "@atoc/genenvs";',
        "const EnvSchema = type({",
        '  alphaMap: { "[string.alpha]": { apiKey: secretEnv("ALPHA_KEY") } },',
        '  ipMap: { "[string.ip]": { key: secretEnv("IP_KEY") } },',
        '  regexUnionMap: { "[/foo/|/bar/]": type("\'UNION_SECRET\'").configure({ secret: true }) },',
        "});",
        "export const config = makeConfig(",
        "  makeEnv(EnvSchema, { alphaMap: {}, ipMap: {}, regexUnionMap: {} }),",
        '  { file: "config.yaml", dirs: ["."], keys: [".alphaMap", ".ipMap", ".regexUnionMap"] },',
        ");",
      ].join("\n"),
    );

    const res = await runCli(
      ["docs", "prod", "--format", "json-schema", "--cwd", dir],
      dir,
      {
        ALPHA_KEY: "LEAKED_ALPHA_SECRET_VALUE",
        IP_KEY: "LEAKED_IP_SECRET",
      },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toContain("LEAKED_ALPHA_SECRET_VALUE");
    expect(res.stdout).not.toContain("LEAKED_IP_SECRET");
    expect(res.stdout).not.toContain("UNION_SECRET");
    const parsed = JSON.parse(res.stdout) as {
      properties?: {
        alphaMap?: {
          patternProperties?: Record<
            string,
            {
              properties?: {
                apiKey?: {
                  writeOnly?: boolean;
                  "x-source-env"?: string;
                  default?: unknown;
                };
              };
            }
          >;
        };
        ipMap?: {
          patternProperties?: Record<
            string,
            {
              properties?: {
                key?: {
                  writeOnly?: boolean;
                  "x-source-env"?: string;
                  default?: unknown;
                };
              };
            }
          >;
        };
        regexUnionMap?: {
          patternProperties?: Record<
            string,
            { writeOnly?: boolean; const?: unknown }
          >;
        };
      };
    };

    const alphaPatterns = Object.values(
      parsed.properties?.alphaMap?.patternProperties ?? {},
    );
    expect(alphaPatterns.length).toBeGreaterThan(0);
    for (const pat of alphaPatterns) {
      expect(pat.properties?.apiKey?.writeOnly).toBe(true);
      expect(pat.properties?.apiKey?.default).toBeUndefined();
    }

    const ipPatterns = Object.values(
      parsed.properties?.ipMap?.patternProperties ?? {},
    );
    expect(ipPatterns.length).toBe(2);
    for (const pat of ipPatterns) {
      expect(pat.properties?.key?.writeOnly).toBe(true);
      expect(pat.properties?.key?.default).toBeUndefined();
    }

    const unionPatterns = Object.values(
      parsed.properties?.regexUnionMap?.patternProperties ?? {},
    );
    expect(unionPatterns.length).toBe(2);
    for (const pat of unionPatterns) {
      expect(pat.writeOnly).toBe(true);
      expect(pat.const).toBeUndefined();
    }
  });

  test("docs --format json-schema distinguishes direct nested index secrets from public sibling properties", async () => {
    const dir = await mkdtemp(
      path.join(tmpdir(), "genenvs-cli-direct-nested-index-"),
    );
    await writeFile(
      path.join(dir, "prod.env.ts"),
      [
        'import { type } from "arktype";',
        'import { makeConfig, makeEnv } from "@atoc/genenvs";',
        "const MatrixSchema = type({",
        "  matrix: {",
        '    "[string]": {',
        '      publicName: type("string").default("PUB_DEFAULT"),',
        '      "[string]": type("string").configure({ secret: true, examples: ["SECRET_EX"] }),',
        "    },",
        "  },",
        "});",
        "export const config = makeConfig(",
        "  makeEnv(MatrixSchema, { matrix: {} }),",
        '  { file: "config.yaml", dirs: ["."], keys: [".matrix"] },',
        ");",
      ].join("\n"),
    );

    const res = await runCli(
      ["docs", "prod", "--format", "json-schema", "--cwd", dir],
      dir,
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toContain("SECRET_EX");
    const parsed = JSON.parse(res.stdout) as {
      properties?: {
        matrix?: {
          additionalProperties?: {
            writeOnly?: boolean;
            properties?: {
              publicName?: { default?: unknown; writeOnly?: boolean };
            };
            additionalProperties?: {
              writeOnly?: boolean;
              examples?: unknown;
            };
          };
        };
      };
    };

    const outer = parsed.properties?.matrix?.additionalProperties;
    expect(outer?.writeOnly).toBeUndefined();
    expect(outer?.properties?.publicName?.writeOnly).toBeUndefined();
    expect(outer?.properties?.publicName?.default).toBe("PUB_DEFAULT");
    expect(outer?.additionalProperties?.writeOnly).toBe(true);
    expect(outer?.additionalProperties?.examples).toBeUndefined();
  });

  test("docs --format json-schema sanitizes recursive scope index signatures targeting primitive-secret arrays and tuples", async () => {
    const dir = await mkdtemp(
      path.join(tmpdir(), "genenvs-cli-rec-arr-tuple-"),
    );
    await writeFile(
      path.join(dir, "prod.env.ts"),
      [
        'import { scope, type } from "arktype";',
        'import { makeConfig, makeEnv } from "@atoc/genenvs";',
        "const s = scope({",
        '  SecretStr: type("string").configure({ secret: true }),',
        '  RecArr: "(SecretStr | RecMap)[]",',
        '  RecMap: { "[string]": "RecArr" },',
        '  RecTuple: ["SecretStr", "RecMap?"],',
        "});",
        "const RootSchema = type({",
        '  arrRoot: s.type("RecMap").default(() => ({ a: ["LEAK_PRIM_ARR_SECRET"] })),',
        '  tupRoot: { "[string]": s.type("RecTuple") },',
        "});",
        "export const config = makeConfig(",
        "  makeEnv(RootSchema, { tupRoot: {} }),",
        '  { file: "config.yaml", dirs: ["."], keys: [".arrRoot", ".tupRoot"] },',
        ");",
      ].join("\n"),
    );

    const res = await runCli(
      ["docs", "prod", "--format", "json-schema", "--cwd", dir],
      dir,
    );
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toContain("LEAK_PRIM_ARR_SECRET");
    const parsed = JSON.parse(res.stdout) as {
      properties?: {
        arrRoot?: { default?: unknown };
        tupRoot?: { additionalProperties?: { writeOnly?: boolean } };
      };
      $defs?: {
        RecArr?: { writeOnly?: boolean };
      };
    };
    expect(parsed.properties?.arrRoot?.default).toBeUndefined();
    expect(parsed.$defs?.RecArr?.writeOnly).toBe(true);
    expect(parsed.properties?.tupRoot?.additionalProperties?.writeOnly).toBe(
      true,
    );
  });

  test("supports --out-dir on generate and diff --disk without .envs wrapper and enforces safety rules", async () => {
    const repoDir = await mkdtemp(path.join(tmpdir(), "genenvs-cli-outdir-"));
    const envsDir = path.join(repoDir, "envs");
    await mkdir(envsDir, { recursive: true });
    await writeFile(
      path.join(envsDir, "prod.env.ts"),
      [
        'import { type } from "arktype";',
        'import { makeConfig, makeEnv } from "@atoc/genenvs";',
        "const Schema = type({",
        '  api: { port: type("number").default(3001) },',
        '  web: { port: type("number").default(3000) },',
        "});",
        "export const config = makeConfig(",
        "  makeEnv(Schema, { api: {}, web: {} }),",
        '  { file: ".env", dirs: ["apps/api"], keys: [".api"], project: "api" },',
        '  { file: ".env", dirs: ["apps/web"], keys: [".web"], project: "web" },',
        ");",
      ].join("\n"),
    );

    const genRes = await runCli(
      ["generate", "prod", "--out-dir", "."],
      repoDir,
    );
    expect(genRes.exitCode).toBe(0);
    expect(await pathExists(path.join(repoDir, ".envs"))).toBe(false);
    expect(
      await readFile(path.join(repoDir, "apps", "api", ".env"), "utf8"),
    ).toContain("API_PORT=3001");
    expect(
      await readFile(path.join(repoDir, "apps", "web", ".env"), "utf8"),
    ).toContain("WEB_PORT=3000");

    const cleanDiff = await runCli(
      ["diff", "prod", "--disk", "--out-dir", "."],
      repoDir,
    );
    expect(cleanDiff.exitCode).toBe(0);

    await writeFile(
      path.join(repoDir, "apps", "api", ".env"),
      "API_PORT=9999\n",
    );
    const driftDiff = await runCli(
      ["diff", "prod", "--disk", "--out-dir=."],
      repoDir,
    );
    expect(driftDiff.exitCode).toBe(1);
    expect(driftDiff.stdout).toContain("-API_PORT=9999");

    const flatRes = await runCli(
      [
        "generate",
        "prod",
        "--project",
        "api",
        "--out-dir",
        "flat-out",
        "--flat",
      ],
      repoDir,
    );
    expect(flatRes.exitCode).toBe(0);
    expect(
      await readFile(path.join(repoDir, "flat-out", ".env"), "utf8"),
    ).toContain("API_PORT=3001");

    const conflict = await runCli(
      ["generate", "prod", "--out-dir", ".", "--rebase", "./dist"],
      repoDir,
    );
    expect(conflict.exitCode).toBe(1);
    expect(conflict.stderr).toContain("cannot be used together");

    const unsupported = await runCli(["check", "--out-dir", "."], repoDir);
    expect(unsupported.exitCode).toBe(1);
    expect(unsupported.stderr).toContain(
      "--out-dir can only be used with generate or diff --disk",
    );

    const realTarget = path.join(repoDir, "real-out");
    const symTarget = path.join(repoDir, "sym-out");
    await mkdir(realTarget, { recursive: true });
    await symlink(realTarget, symTarget);
    const symRes = await runCli(
      ["generate", "prod", "--out-dir", "sym-out"],
      repoDir,
    );
    expect(symRes.exitCode).toBe(1);
    expect(symRes.stderr).toContain("symbolic link");
  });
});
