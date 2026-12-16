import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

type CommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

async function run(command: string[], cwd: string): Promise<CommandResult> {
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

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function runChecked(command: string[], cwd: string): Promise<string> {
  const result = await run(command, cwd);
  assert(
    result.exitCode === 0,
    `Command failed (${command.join(" ")}):\n${result.stdout}\n${result.stderr}`,
  );
  return result.stdout;
}

const packageDir = path.resolve(import.meta.dir, "..");
const temporaryDir = await mkdtemp(path.join(tmpdir(), "genenvs-artifact-"));

try {
  const archive = (
    await runChecked(
      [
        process.execPath,
        "pm",
        "pack",
        "--destination",
        temporaryDir,
        "--ignore-scripts",
        "--quiet",
      ],
      packageDir,
    )
  ).trim();
  await runChecked(["tar", "-xzf", archive, "-C", temporaryDir], packageDir);

  const packedPackage = path.join(temporaryDir, "package");
  const packedFiles = await readdir(packedPackage, { recursive: true });
  for (const expected of [
    "package.json",
    "README.md",
    "LICENSE",
    "dist/index.js",
    "dist/index.d.ts",
  ]) {
    assert(
      packedFiles.includes(expected),
      `Packed artifact is missing ${expected}`,
    );
  }
  assert(
    !packedFiles.some(
      (file) => file.includes(".test.") || file.startsWith("src/"),
    ),
    "Packed artifact contains source tests",
  );

  const manifest = JSON.parse(
    await readFile(path.join(packedPackage, "package.json"), "utf8"),
  ) as {
    name?: string;
    version?: string;
    main?: string;
    types?: string;
    bin?: { genenvs?: string };
  };
  assert(
    manifest.name === "@atoc/genenvs",
    "Packed package has the wrong name",
  );
  assert(
    manifest.main === "./dist/index.js",
    "Packed package has the wrong entry",
  );
  assert(
    manifest.types === "./dist/index.d.ts",
    "Packed package has the wrong types entry",
  );
  assert(
    manifest.bin?.genenvs === "dist/index.js",
    "Packed package has the wrong CLI entry",
  );

  await mkdir(path.join(temporaryDir, "node_modules"), { recursive: true });
  await symlink(
    path.join(packageDir, "node_modules/arktype"),
    path.join(temporaryDir, "node_modules/arktype"),
    "dir",
  );

  const packedCli = path.join(packedPackage, "dist/index.js");
  const cliStat = await stat(packedCli);
  assert((cliStat.mode & 0o111) !== 0, "Packed CLI is not executable");
  const help = await run([packedCli, "help"], temporaryDir);
  assert(help.exitCode === 0, `Packed CLI failed:\n${help.stderr}`);
  assert(
    help.stdout.includes("genenvs [command]"),
    "Packed CLI help is invalid",
  );
  assert(help.stdout.includes("check"), "Packed CLI check command is missing");
  assert(help.stdout.includes("diff"), "Packed CLI diff command is missing");
  assert(
    help.stdout.includes("explain"),
    "Packed CLI explain command is missing",
  );
  assert(help.stdout.includes("docs"), "Packed CLI docs command is missing");
  assert(
    help.stdout.includes("secrets"),
    "Packed CLI secrets command is missing",
  );
  assert(
    help.stdout.includes("import"),
    "Packed CLI import command is missing",
  );
  assert(help.stdout.includes("--disk"), "Packed CLI --disk option is missing");
  assert(help.stdout.includes("--all"), "Packed CLI --all option is missing");
  assert(
    help.stdout.includes("external-secret"),
    "Packed CLI external-secret mode is missing",
  );
  assert(help.stdout.includes("gitops"), "Packed CLI gitops mode is missing");
  assert(
    help.stdout.includes("--secrets-yaml"),
    "Packed CLI --secrets-yaml option is missing",
  );
  assert(
    help.stdout.includes("--secrets-env"),
    "Packed CLI --secrets-env option is missing",
  );
  assert(
    help.stdout.includes("--watch"),
    "Packed CLI --watch option is missing",
  );
  assert(
    help.stdout.includes("manifest"),
    "Packed CLI manifest command is missing",
  );
  assert(
    help.stdout.includes("kubernetes"),
    "Packed CLI kubernetes command is missing",
  );
  assert(help.stdout.includes("exec"), "Packed CLI exec command is missing");
  assert(
    help.stdout.includes("--allow-plaintext-secrets"),
    "Packed CLI secret option is missing",
  );
  const version = await run([packedCli, "--version"], temporaryDir);
  assert(
    version.exitCode === 0,
    `Packed CLI --version failed:\n${version.stderr}`,
  );
  assert(
    version.stdout.trim() === manifest.version,
    `Packed CLI version ${version.stdout.trim()} does not match package.json ${manifest.version}`,
  );

  const consumerDir = path.join(temporaryDir, "consumer");
  const installedPackage = path.join(consumerDir, "node_modules/@atoc/genenvs");
  await mkdir(path.dirname(installedPackage), { recursive: true });
  await symlink(packedPackage, installedPackage, "dir");
  await symlink(
    path.join(packageDir, "node_modules/arktype"),
    path.join(consumerDir, "node_modules/arktype"),
    "dir",
  );
  await writeFile(
    path.join(consumerDir, "smoke.ts"),
    `
import { generateEnv, makeConfig, makeEnv, renderEnv, type } from "@atoc/genenvs";

const Schema = type({ value: "string" });
const env = makeEnv(Schema, { value: "consumer" });
const config = makeConfig(env, {
  file: "config.yaml",
  dirs: ["."],
  keys: [".value"],
});
const rendered = renderEnv(config, {
  generatedAt: new Date("2026-01-02T03:04:05.000Z"),
  noEnvComments: true,
  outputRoot: ".",
  secrets: "redact",
});
if (
  rendered.length !== 1 ||
  rendered[0].project !== "default" ||
  rendered[0].format !== "yaml" ||
  Bun.YAML.parse(rendered[0].content).value !== "consumer"
) {
  throw new Error("consumer rendering failed");
}
    let output = "";
    await generateEnv(config, {
      dryRun: true,
      envName: "consumer",
      outputRoot: ".",
      fileIndent: "",
      sourceModulePath: import.meta.path,
      noEnvComments: true,
      writer: {
        write(chunk) {
          output += chunk;
          return true;
        },
      },
    });
    if (Bun.YAML.parse(output).value !== "consumer") {
      throw new Error("consumer generation failed");
    }
    const NextSchema = type({ value: "string" });
    const nextConfig = makeConfig(makeEnv(NextSchema, { value: "base" }), {
      file: "config.yaml",
      dirs: ["."],
      keys: [".value"],
    }).withEnv(makeEnv(NextSchema, { value: "immutable" }));
    const [nextRendered] = renderEnv(nextConfig, {
      generatedAt: new Date("2026-01-02T03:04:05.000Z"),
      noEnvComments: true,
      outputRoot: ".",
      secrets: "redact",
    });
    if (Bun.YAML.parse(nextRendered.content).value !== "immutable") {
      throw new Error("consumer withEnv failed");
    }
`,
  );
  await runChecked([process.execPath, "smoke.ts"], consumerDir);

  await writeFile(
    path.join(consumerDir, "delivery.env.ts"),
    `
import { makeConfig, makeEnv, type } from "@atoc/genenvs";
const Schema = type({
  publicValue: "string",
  token: type("string").configure({ secret: true }),
});
export const config = makeConfig(
  makeEnv(Schema, { publicValue: "visible", token: "private-value" }),
  { file: "config.env", dirs: ["."], prefix: "APP", keys: [".publicValue", ".token"] },
);
`,
  );
  await writeFile(
    path.join(consumerDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ["delivery.env.ts"],
    }),
  );
  await runChecked(
    [
      path.join(packageDir, "node_modules/.bin/tsc"),
      "-p",
      path.join(consumerDir, "tsconfig.json"),
    ],
    consumerDir,
  );
  const kubernetes = await run(
    [packedCli, "kubernetes", "delivery", "--allow-plaintext-secrets"],
    consumerDir,
  );
  assert(
    kubernetes.exitCode === 0,
    `Packed Kubernetes command failed:\n${kubernetes.stderr}`,
  );
  assert(
    kubernetes.stdout.includes('APP_PUBLICVALUE: "visible"') &&
      kubernetes.stdout.includes('APP_TOKEN: "private-value"'),
    "Packed Kubernetes output is invalid",
  );
  const executed = await run(
    [
      packedCli,
      "exec",
      "delivery",
      "--allow-plaintext-secrets",
      "--",
      process.execPath,
      "-e",
      "console.log(process.env.APP_PUBLICVALUE + ':' + process.env.APP_TOKEN)",
    ],
    consumerDir,
  );
  assert(
    executed.exitCode === 0,
    `Packed exec command failed:\n${executed.stderr}`,
  );
  assert(
    executed.stdout.trim() === "visible:private-value",
    "Packed exec environment is invalid",
  );

  const docs = await run([packedCli, "docs", "delivery"], consumerDir);
  assert(docs.exitCode === 0, `Packed docs command failed:\n${docs.stderr}`);
  assert(
    docs.stdout.includes("| default | `APP_TOKEN` | [REDACTED] | yes |"),
    "Packed docs output is invalid",
  );

  const jsonSchema = await run(
    [packedCli, "docs", "delivery", "--format", "json-schema"],
    consumerDir,
  );
  assert(
    jsonSchema.exitCode === 0,
    `Packed json-schema command failed:\n${jsonSchema.stderr}`,
  );
  assert(
    !jsonSchema.stdout.includes("private-value"),
    "Packed json-schema leaked secret value",
  );
  const parsedSchema = JSON.parse(jsonSchema.stdout) as {
    properties?: { token?: { writeOnly?: boolean } };
  };
  assert(
    parsedSchema.properties?.token?.writeOnly === true,
    "Packed json-schema missing writeOnly on secret field",
  );

  await writeFile(
    path.join(consumerDir, "dual-arktype.env.ts"),
    `
import { scope, type } from "arktype";
import { makeConfig, makeEnv, secretEnv } from "@atoc/genenvs";

const scopes = scope({
  Direct: {
    pass: secretEnv("Direct secret"),
  },
});
const EnvSchema = type({
  nested: scopes.type("Direct"),
});
export const config = makeConfig(
  makeEnv(EnvSchema, { nested: { pass: "DUAL_ARKTYPE_SECRET" } }),
  { file: ".env", dirs: ["."], keys: [".nested.pass"] },
);
`,
  );
  const dualPreview = await run(
    [packedCli, "generate", "dual-arktype", "--dry-run"],
    consumerDir,
  );
  assert(
    dualPreview.exitCode === 0,
    `Dual arktype preview failed:\n${dualPreview.stderr}`,
  );
  assert(
    !dualPreview.stdout.includes("DUAL_ARKTYPE_SECRET") &&
      dualPreview.stdout.includes('NESTED_PASS="[REDACTED]"'),
    `Dual arktype preview leaked secret:\n${dualPreview.stdout}`,
  );
  const dualSchema = await run(
    [packedCli, "docs", "dual-arktype", "--format", "json-schema"],
    consumerDir,
  );
  assert(
    dualSchema.exitCode === 0 &&
      !dualSchema.stdout.includes("DUAL_ARKTYPE_SECRET"),
    `Dual arktype json-schema failed or leaked:\n${dualSchema.stdout}\n${dualSchema.stderr}`,
  );

  console.log(`Verified packed artifact (${packedFiles.length} entries)`);
} finally {
  await rm(temporaryDir, { recursive: true, force: true });
}
