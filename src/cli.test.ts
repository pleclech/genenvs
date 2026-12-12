import { beforeAll, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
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
): Promise<CommandResult> {
  const subprocess = Bun.spawn(command, {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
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
): Promise<CommandResult> {
  return run([process.execPath, CLI_ENTRY, ...args], cwd, env);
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
  const result = await run([process.execPath, "run", "build"]);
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
      "broken: environment module could not be loaded",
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
      expect(
        await Bun.file(path.join(initRoot, "env-examples", file)).exists(),
      ).toBe(true);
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
    expect(await pathExists(path.join(initRoot, "env-examples"))).toBe(false);
  });

  test("init preserves every existing destination", async () => {
    const initRoot = await mkdtemp(
      path.join(tmpdir(), "genenvs-init-existing-"),
    );
    const examplesDir = path.join(initRoot, "env-examples");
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
    await symlink(outsideRoot, path.join(initRoot, "env-examples"));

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
      "broken: environment module could not be loaded",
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
});
