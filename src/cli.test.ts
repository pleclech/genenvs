import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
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
): Promise<CommandResult> {
  const subprocess = Bun.spawn(command, {
    cwd,
    env: process.env,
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

function runCli(args: string[], cwd = PACKAGE_DIR): Promise<CommandResult> {
  return run([process.execPath, CLI_ENTRY, ...args], cwd);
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

beforeAll(async () => {
  const result = await run([process.execPath, "run", "build"]);
  if (result.exitCode !== 0) {
    throw new Error(`Unable to build CLI:\n${result.stdout}\n${result.stderr}`);
  }
});

describe("built CLI", () => {
  test("help, list, and initialization work", async () => {
    const help = await runCli(["help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("genenvs [command]");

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
});
