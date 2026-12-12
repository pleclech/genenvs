import { stat } from "node:fs/promises";
import path from "node:path";
import { Glob } from "bun";
import { printDiffContent, printUnifiedHunkDiff } from "./diff";
import { runInit } from "./init";
import { generateEnv, renderEnv, validateDestinationPath } from "./render";
import type {
  ExportEnv,
  ExportEnvSchema,
  RenderedEnvVariable,
  SecretRenderPolicy,
} from "./types";
import { serializeYamlObject } from "./yaml";

const loadedEnvironmentConfigs = new Map<string, ExportEnv<ExportEnvSchema>>();

function validateEnvironmentName(envName: string): void {
  if (
    envName.length === 0 ||
    envName === "." ||
    envName === ".." ||
    envName.includes("/") ||
    envName.includes("\\") ||
    envName.includes("\0")
  ) {
    throw new Error(`invalid environment name: ${envName}`);
  }
}

async function loadEnvironmentConfig(
  envName: string,
  baseDir = process.cwd(),
): Promise<{
  config: ExportEnv<ExportEnvSchema>;
  modulePath: string;
}> {
  validateEnvironmentName(envName);

  const modName = `${envName}.env.ts`;
  const modPath = path.resolve(baseDir, modName);
  let envConfig = loadedEnvironmentConfigs.get(modPath);
  if (!envConfig) {
    const mod = await import(modPath);
    const importedConfig = mod.config as ExportEnv<ExportEnvSchema> | undefined;
    if (!importedConfig) {
      throw new Error(`No config found for ${envName}`);
    }

    const snapshot = {
      env: importedConfig.env,
      paths: importedConfig.paths.map((config) => ({
        ...config,
        dirs: [...config.dirs],
        keys: [...config.keys],
      })),
      setEnv(env: ExportEnvSchema) {
        snapshot.env = env;
      },
    } satisfies ExportEnv<ExportEnvSchema>;
    loadedEnvironmentConfigs.set(modPath, snapshot);
    envConfig = snapshot;
  }

  return { config: envConfig, modulePath: modPath };
}

export async function generateEnvByName(
  dryRun: boolean,
  envName: string,
  baseDir: string,
  noEnvComments: boolean,
  projects?: string[],
  flat = false,
  allowPlaintextSecrets = false,
) {
  const { config, modulePath } = await loadEnvironmentConfig(envName);

  return await generateEnv(
    dryRun,
    envName,
    config,
    "  ",
    modulePath,
    baseDir,
    undefined,
    noEnvComments,
    projects,
    flat,
    allowPlaintextSecrets,
  );
}

type KubernetesResourceFilter = "all" | "configmap" | "secret";

const KUBERNETES_NAMESPACE_PATTERN = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const VALUE_OPTIONS = new Set([
  "--cwd",
  "--project",
  "--rebase",
  "--only",
  "--namespace",
]);

type CliOptions = {
  allowPlaintextSecrets: boolean;
  dryRun: boolean;
  cwd: string;
  noEnvComments: boolean;
  projects?: string[];
  rebase?: string;
  flat: boolean;
  only?: KubernetesResourceFilter;
  namespace?: string;
};

type CliCommand =
  | {
      name: "generate";
      description: string;
      options: CliOptions;
      args: string[];
    }
  | { name: "help"; description: string; options: CliOptions; args: string[] }
  | { name: "check"; description: string; options: CliOptions; args: string[] }
  | { name: "diff"; description: string; options: CliOptions; args: string[] }
  | {
      name: "manifest";
      description: string;
      options: CliOptions;
      args: string[];
    }
  | {
      name: "kubernetes";
      description: string;
      options: CliOptions;
      args: string[];
    }
  | { name: "exec"; description: string; options: CliOptions; args: string[] }
  | { name: "list"; description: string; options: CliOptions; args: string[] }
  | { name: "init"; description: string; options: CliOptions; args: string[] };

async function loadEnvironmentForCli(
  envName: string,
  baseDir: string,
): ReturnType<typeof loadEnvironmentConfig> {
  try {
    return await loadEnvironmentConfig(envName, baseDir);
  } catch {
    throw new Error(`${envName}: environment module could not be loaded`);
  }
}

async function renderEnvironmentForDiff(
  envName: string,
  baseDir: string,
  projects?: readonly string[],
): Promise<Map<string, string>> {
  const loaded = await loadEnvironmentForCli(envName, baseDir);

  try {
    const renderedFiles = renderEnv(loaded.config, {
      fileIndent: "  ",
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot: baseDir,
      projects,
      secrets: "redact",
      sourceModulePath: loaded.modulePath,
    });
    return new Map(
      renderedFiles.map((artifact) => [
        path.relative(baseDir, artifact.path).split(path.sep).join("/"),
        artifact.content,
      ]),
    );
  } catch (error) {
    throw new Error(
      `${envName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function printEnvironmentManifest(
  envName: string,
  baseDir: string,
  projects?: readonly string[],
  allowPlaintextSecrets = false,
): Promise<void> {
  const loaded = await loadEnvironmentForCli(envName, baseDir);

  try {
    const artifacts = renderEnv(loaded.config, {
      fileIndent: "  ",
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot: baseDir,
      projects,
      secrets: allowPlaintextSecrets ? "include" : "redact",
      sourceModulePath: loaded.modulePath,
    })
      .map((artifact) => ({
        project: artifact.project,
        path: path.relative(baseDir, artifact.path).split(path.sep).join("/"),
        format: artifact.format,
        content: artifact.content,
      }))
      .sort((left, right) => left.path.localeCompare(right.path));

    console.log(
      JSON.stringify(
        {
          schemaVersion: 1,
          environment: envName,
          artifacts,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    throw new Error(
      `${envName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

async function renderEnvironmentVariables(
  envName: string,
  baseDir: string,
  projects: readonly string[] | undefined,
  secretsPolicy: SecretRenderPolicy,
): Promise<Map<string, Map<string, RenderedEnvVariable>>> {
  const loaded = await loadEnvironmentForCli(envName, baseDir);

  try {
    const renderedFiles = renderEnv(loaded.config, {
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot: baseDir,
      projects,
      secrets: secretsPolicy,
      sourceModulePath: loaded.modulePath,
    });
    const envFiles = renderedFiles.filter(
      (artifact) => artifact.format === "env",
    );
    if (envFiles.length === 0) {
      throw new Error("selected projects do not define any .env artifacts");
    }

    const variablesByProject = new Map<
      string,
      Map<string, RenderedEnvVariable>
    >();
    for (const artifact of envFiles) {
      const projectVariables =
        variablesByProject.get(artifact.project) ??
        new Map<string, RenderedEnvVariable>();
      for (const variable of artifact.variables ?? []) {
        const existing = projectVariables.get(variable.name);
        if (
          existing &&
          (existing.value !== variable.value ||
            existing.secret !== variable.secret)
        ) {
          throw new Error(
            `conflicting ENV key <${variable.name}> in project <${artifact.project}>`,
          );
        }
        projectVariables.set(variable.name, variable);
      }
      variablesByProject.set(artifact.project, projectVariables);
    }
    return variablesByProject;
  } catch (error) {
    throw new Error(
      `${envName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function kubernetesResourceName(project: string, envName: string): string {
  const name = `genenvs-${project}-${envName}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  if (!name) throw new Error("unable to derive a Kubernetes resource name");
  return name;
}

async function printKubernetesResources(
  envName: string,
  baseDir: string,
  projects: readonly string[] | undefined,
  allowPlaintextSecrets: boolean,
  only: KubernetesResourceFilter = "all",
  namespace?: string,
): Promise<void> {
  const secretsPolicy: SecretRenderPolicy =
    only === "configmap"
      ? "redact"
      : allowPlaintextSecrets
        ? "include"
        : "error";
  const variablesByProject = await renderEnvironmentVariables(
    envName,
    baseDir,
    projects,
    secretsPolicy,
  );
  const resources: unknown[] = [];
  const resourceNames = new Set<string>();

  for (const [project, variables] of Array.from(
    variablesByProject.entries(),
  ).sort(([left], [right]) => left.localeCompare(right))) {
    const publicData = Object.create(null) as Record<string, string>;
    const secretData = Object.create(null) as Record<string, string>;
    for (const variable of Array.from(variables.values()).sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable.name)) {
        throw new Error(
          `${envName}: ENV key <${variable.name}> is not valid for Kubernetes`,
        );
      }
      (variable.secret ? secretData : publicData)[variable.name] =
        variable.value;
    }

    const name = kubernetesResourceName(project, envName);
    if (only !== "secret" && Object.keys(publicData).length > 0) {
      if (resourceNames.has(name)) {
        throw new Error(
          `${envName}: multiple resources resolve to Kubernetes name <${name}>`,
        );
      }
      resourceNames.add(name);
      resources.push({
        apiVersion: "v1",
        kind: "ConfigMap",
        metadata: namespace ? { name, namespace } : { name },
        data: publicData,
      });
    }
    if (only !== "configmap" && Object.keys(secretData).length > 0) {
      const secretName = `${name.slice(0, 55).replace(/-+$/g, "")}-secrets`;
      if (resourceNames.has(secretName)) {
        throw new Error(
          `${envName}: multiple resources resolve to Kubernetes name <${secretName}>`,
        );
      }
      resourceNames.add(secretName);
      resources.push({
        apiVersion: "v1",
        kind: "Secret",
        metadata: namespace
          ? { name: secretName, namespace }
          : { name: secretName },
        type: "Opaque",
        stringData: secretData,
      });
    }
  }

  if (resources.length === 0) {
    throw new Error(
      `${envName}: selected projects do not define any Kubernetes ${only === "configmap" ? "ConfigMap " : only === "secret" ? "Secret " : ""}resources`,
    );
  }

  console.log(
    resources.map((resource) => serializeYamlObject(resource)).join("\n---\n"),
  );
}

async function executeWithEnvironment(
  envName: string,
  command: readonly string[],
  baseDir: string,
  projects: readonly string[] | undefined,
  allowPlaintextSecrets: boolean,
): Promise<number> {
  const variablesByProject = await renderEnvironmentVariables(
    envName,
    baseDir,
    projects,
    allowPlaintextSecrets ? "include" : "error",
  );
  const childEnv = { ...process.env };
  const injected = new Map<string, string>();
  for (const variables of variablesByProject.values()) {
    for (const variable of variables.values()) {
      const existing = injected.get(variable.name);
      if (existing !== undefined && existing !== variable.value) {
        throw new Error(
          `${envName}: conflicting ENV key <${variable.name}> across selected projects`,
        );
      }
      injected.set(variable.name, variable.value);
      childEnv[variable.name] = variable.value;
    }
  }

  const child = Bun.spawn([...command], {
    cwd: baseDir,
    env: childEnv,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  return await child.exited;
}

async function diffEnvironments(
  leftEnvName: string,
  rightEnvName: string,
  baseDir: string,
  projects?: readonly string[],
): Promise<boolean> {
  const leftArtifacts = await renderEnvironmentForDiff(
    leftEnvName,
    baseDir,
    projects,
  );
  const rightArtifacts = await renderEnvironmentForDiff(
    rightEnvName,
    baseDir,
    projects,
  );
  const artifactPaths = Array.from(
    new Set([...leftArtifacts.keys(), ...rightArtifacts.keys()]),
  ).sort((a, b) => a.localeCompare(b));
  let changed = false;

  for (const artifactPath of artifactPaths) {
    const leftContent = leftArtifacts.get(artifactPath);
    const rightContent = rightArtifacts.get(artifactPath);
    if (leftContent === rightContent) continue;

    changed = true;
    console.log(
      `--- ${leftContent === undefined ? "/dev/null" : `${leftEnvName}:${artifactPath}`}`,
    );
    console.log(
      `+++ ${rightContent === undefined ? "/dev/null" : `${rightEnvName}:${artifactPath}`}`,
    );
    if (leftContent !== undefined && rightContent !== undefined) {
      printUnifiedHunkDiff(leftContent, rightContent);
    } else {
      if (leftContent !== undefined) printDiffContent("-", leftContent);
      if (rightContent !== undefined) printDiffContent("+", rightContent);
    }
  }

  return changed;
}

async function checkEnvironments(
  baseDir: string,
  projects?: readonly string[],
): Promise<void> {
  const glob = new Glob("*.env.ts");
  const environmentNames: string[] = [];
  for await (const file of glob.scan(baseDir)) {
    environmentNames.push(file.replace(/\.env\.ts$/, ""));
  }
  environmentNames.sort((a, b) => a.localeCompare(b));

  if (environmentNames.length === 0) {
    throw new Error(`No environment files found in ${baseDir}`);
  }

  for (const envName of environmentNames) {
    const loaded = await loadEnvironmentForCli(envName, baseDir);

    try {
      const renderedFiles = renderEnv(loaded.config, {
        fileIndent: "  ",
        generatedAt: new Date(0),
        outputRoot: baseDir,
        projects,
        secrets: "redact",
        sourceModulePath: loaded.modulePath,
      });
      for (const renderedFile of renderedFiles) {
        await validateDestinationPath(baseDir, renderedFile.path);
      }
    } catch (error) {
      throw new Error(
        `${envName}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    console.log(`✓ ${envName}`);
  }

  console.log(
    `Checked ${environmentNames.length} environment${environmentNames.length === 1 ? "" : "s"}`,
  );
}

async function printProjects(baseDir: string) {
  const glob = new Glob("*.env.ts");
  const environmentNames: string[] = [];
  for await (const file of glob.scan(baseDir)) {
    const envName = file.replace(/\.env\.ts$/, "");
    if (envName === "base") continue;
    environmentNames.push(envName);
  }
  environmentNames.sort((a, b) => a.localeCompare(b));

  const projects = Object.create(null) as Record<
    string,
    Record<string, { keys: Set<string>; files: Set<string> }>
  >;
  for (const envName of environmentNames) {
    const { config: envConfig } = await loadEnvironmentForCli(envName, baseDir);

    for (const config of envConfig.paths) {
      const projectName = config.project ?? "default";
      const currentProject =
        projects[projectName] ??
        (Object.create(null) as Record<
          string,
          { keys: Set<string>; files: Set<string> }
        >);
      const currentEnv = currentProject[envName] ?? {
        keys: new Set(),
        files: new Set(),
      };
      for (const key of config.keys) {
        currentEnv.keys.add(key);
      }
      currentEnv.files.add(config.file);
      for (const file of config.files ?? []) {
        currentEnv.files.add(file);
      }
      currentProject[envName] = currentEnv;
      projects[projectName] = currentProject;
    }
  }

  console.log("\nAvailable projects:");
  console.log("------------------");
  for (const [project, projectInfo] of Object.entries(projects).sort(
    ([left], [right]) => left.localeCompare(right),
  )) {
    console.log(`\n${project}:`);
    for (const [envName, envInfo] of Object.entries(projectInfo)) {
      console.log(`  ${envName}:`);
      console.log(`  - Files: ${Array.from(envInfo.files).join(", ")}`);
      console.log(`    Keys:  ${Array.from(envInfo.keys).join(", ")}`);
    }
  }
}

function printHelp() {
  console.log(`
genenvs - Environment Configuration Generator

Usage:
  genenvs [command] [options] [arguments]

Commands:
  generate <env-name>    Generate environment configuration files
  check                  Validate all environment configurations
  diff <left> <right>    Compare two environments with secrets redacted
  manifest <env-name>    Print a deterministic JSON manifest (redacted by default)
  kubernetes <env-name>  Print Kubernetes ConfigMap and Secret YAML
  exec <env-name> -- <command...>
                         Run a command with generated environment variables
  init                   Initialize example environment files
  list                   List available projects
  help                   Show this help message

Options:
  --dry-run             Show what would be generated without writing files
  --allow-plaintext-secrets
                        Permit secret fields in generated or delivered output
  --cwd <path>          Change the working directory (default: current directory)
  --no-env-comments     Omit generated headers across all formats and comments in .env files
  --project <name>      Project name to filter (comma-separated or repeatable)
  --rebase <path>       Output directory for generated files (default: same as input)
  --flat                Generate all files in the root of the output directory (requires --rebase)
  --only <type>         Filter Kubernetes resources: all, configmap, or secret
  --namespace <name>    Set metadata.namespace on generated Kubernetes resources

Examples:
  genenvs init                          Initialize example environment files
  genenvs generate local                Generate local environment config
  genenvs check                         Validate every environment
  genenvs diff local prod               Compare local and prod safely
  genenvs manifest prod                 Print redacted artifacts as JSON
  genenvs manifest prod --allow-plaintext-secrets
                                         Print artifacts with plaintext secrets as JSON
  genenvs kubernetes prod --project api --only configmap --namespace prod
                                         Print ConfigMap YAML without plaintext secrets
  genenvs kubernetes prod --project api --allow-plaintext-secrets
                                         Print ConfigMap and Secret YAML
  genenvs exec local --project api --allow-plaintext-secrets -- bun run start
                                         Run a command without writing env files
  genenvs generate prod --dry-run       Preview prod environment config
  genenvs generate prod --allow-plaintext-secrets  Write marked secrets
  genenvs generate local --cwd ./project Generate from specific directory
  genenvs generate local --rebase ./output  Generate files in output directory
  genenvs generate local --rebase ./out --flat  Generate all files in ./out directory
`);
}

function parseCliArgs(args: string[]): CliCommand {
  const projects: string[] = [];
  const options: CliOptions = {
    allowPlaintextSecrets: false,
    dryRun: false,
    cwd: process.cwd(),
    noEnvComments: false,
    projects,
    flat: false,
  };
  const command = args[0];
  if (command === "--help" || command === "-h") {
    return { name: "help", description: "Show help", options, args: [] };
  }
  const parsedArgs: string[] = [];

  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (command === "exec" && arg === "--") {
      parsedArgs.push(...args.slice(i));
      break;
    }

    const eqIndex = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const candidateFlag = eqIndex > 2 ? arg.slice(0, eqIndex) : "";
    const hasInlineValue = eqIndex > 2 && VALUE_OPTIONS.has(candidateFlag);
    const flag = hasInlineValue ? candidateFlag : arg;
    const inlineValue = hasInlineValue ? arg.slice(eqIndex + 1) : undefined;

    const readOptionValue = (
      missingMessage: string,
      allowEmptyInline = false,
    ): string => {
      if (inlineValue !== undefined) {
        if (!allowEmptyInline && inlineValue.length === 0) {
          throw new Error(missingMessage);
        }
        return inlineValue;
      }
      i++;
      if (i >= args.length) {
        throw new Error(missingMessage);
      }
      return args[i];
    };

    switch (flag) {
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--allow-plaintext-secrets":
        options.allowPlaintextSecrets = true;
        break;
      case "--cwd":
        options.cwd = readOptionValue("--cwd requires a directory path");
        break;
      case "--no-env-comments":
        options.noEnvComments = true;
        break;
      case "--project": {
        const rawProjects = readOptionValue("--project requires project names");
        const items = rawProjects.split(",").filter((item) => item.length > 0);
        if (items.length === 0) {
          throw new Error("--project requires project names");
        }
        // Support comma-separated and repeatable --project flags
        projects.push(...items);
        break;
      }
      case "--rebase":
        options.rebase = readOptionValue("--rebase requires a directory path");
        break;
      case "--flat":
        options.flat = true;
        break;
      case "--only": {
        const value = readOptionValue(
          "--only requires a resource type: all, configmap, or secret",
          true,
        );
        if (value !== "all" && value !== "configmap" && value !== "secret") {
          throw new Error(
            `--only must be one of: all, configmap, secret (received <${value}>)`,
          );
        }
        options.only = value;
        break;
      }
      case "--namespace": {
        const value = readOptionValue(
          "--namespace requires a Kubernetes namespace name",
          true,
        );
        if (!KUBERNETES_NAMESPACE_PATTERN.test(value)) {
          throw new Error(
            `invalid Kubernetes namespace <${value}>: expected lowercase DNS label`,
          );
        }
        options.namespace = value;
        break;
      }
      case "--help":
      case "-h":
        return { name: "help", description: "Show help", options, args: [] };
      default:
        if (arg.startsWith("-")) {
          throw new Error(
            `Unknown option: ${arg}\nUse 'genenvs help' to see available options`,
          );
        }
        parsedArgs.push(arg);
    }
  }

  // Validate that --flat is only used with --rebase
  if (options.flat && !options.rebase) {
    throw new Error("--flat can only be used with --rebase");
  }

  if (
    command !== "kubernetes" &&
    (options.only !== undefined || options.namespace !== undefined)
  ) {
    throw new Error("--only and --namespace can only be used with kubernetes");
  }

  switch (command) {
    case "generate":
      if (parsedArgs.length !== 1) {
        throw new Error(
          "generate command requires exactly one argument: the environment name",
        );
      }
      return {
        name: "generate",
        description: "Generate environment configuration",
        options,
        args: parsedArgs,
      };
    case "check":
      if (parsedArgs.length !== 0) {
        throw new Error("check command requires no arguments");
      }
      return {
        name: "check",
        description: "Validate all environment configurations",
        options,
        args: [],
      };
    case "diff":
      if (parsedArgs.length !== 2) {
        throw new Error(
          "diff command requires exactly two arguments: the environment names",
        );
      }
      return {
        name: "diff",
        description: "Compare two environments with secrets redacted",
        options,
        args: parsedArgs,
      };
    case "manifest":
      if (parsedArgs.length !== 1) {
        throw new Error(
          "manifest command requires exactly one argument: the environment name",
        );
      }
      return {
        name: "manifest",
        description: "Print a deterministic redacted JSON manifest",
        options,
        args: parsedArgs,
      };
    case "kubernetes":
      if (parsedArgs.length !== 1) {
        throw new Error(
          "kubernetes command requires exactly one argument: the environment name",
        );
      }
      return {
        name: "kubernetes",
        description: "Print Kubernetes ConfigMap and Secret YAML",
        options,
        args: parsedArgs,
      };
    case "exec":
      if (
        parsedArgs.length < 3 ||
        parsedArgs[1] !== "--" ||
        parsedArgs[2].length === 0
      ) {
        throw new Error(
          "exec command requires an environment name and command: exec <env-name> -- <command...>",
        );
      }
      return {
        name: "exec",
        description: "Run a command with generated environment variables",
        options,
        args: parsedArgs,
      };
    case "list":
      // require no args
      if (parsedArgs.length !== 0) {
        throw new Error("list command requires no arguments");
      }
      return {
        name: "list",
        description: "List available projects",
        options,
        args: [],
      };
    case "init":
      // require no args
      if (parsedArgs.length !== 0) {
        throw new Error("init command requires no arguments");
      }
      return {
        name: "init",
        description: "Initialize example environment files",
        options,
        args: [],
      };
    case "help":
      return { name: "help", description: "Show help", options, args: [] };
    default:
      throw new Error(
        `Unknown command: ${command}\nUse 'genenvs help' to see available commands`,
      );
  }
}

/**
 * Validates and resolves a directory path
 * @param dir - Directory path to validate
 * @returns Absolute path to the directory
 * @throws Error if directory is invalid
 */
async function validateDirectory(dir: string): Promise<string> {
  const absPath = path.resolve(dir);
  try {
    const dirStat = await stat(absPath);
    if (!dirStat.isDirectory()) {
      throw new Error(`Path is not a directory: ${dir}`);
    }
    return absPath;
  } catch (error) {
    if (error instanceof Error) {
      throw error;
    }
    throw new Error(`Invalid directory path: ${dir}`);
  }
}

export async function runCli() {
  try {
    const args = process.argv.slice(2);
    if (args.length === 0) {
      printHelp();
      process.exit(1);
    }

    const command = parseCliArgs(args);

    // Validate and change directory if --cwd is specified
    if (command.options.cwd !== process.cwd()) {
      const targetDir = await validateDirectory(command.options.cwd);
      process.chdir(targetDir);
      command.options.cwd = targetDir;
      if (
        command.name !== "diff" &&
        command.name !== "manifest" &&
        command.name !== "kubernetes" &&
        command.name !== "exec"
      ) {
        console.log(`Changed working directory to: ${targetDir}`);
      }
    }

    // Validate rebase directory if specified
    if (command.name === "generate" && command.options.rebase) {
      // get absolute path
      const rebaseDir = path.resolve(command.options.rebase);

      // Reject existing files, but let generation create directories only after
      // the complete export plan has passed validation.
      try {
        const rebaseStat = await stat(rebaseDir);
        if (!rebaseStat.isDirectory()) {
          throw new Error(`Path is not a directory: ${command.options.rebase}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      const envDir = command.options.flat
        ? rebaseDir
        : path.join(rebaseDir, ".envs");
      command.options.rebase = envDir;
      console.log(`Output directory set to: ${envDir}`);
    }

    switch (command.name) {
      case "help":
        printHelp();
        break;
      case "generate":
        {
          const baseDir = command.options.rebase ?? process.cwd();
          await generateEnvByName(
            command.options.dryRun,
            command.args[0],
            baseDir,
            command.options.noEnvComments,
            command.options.projects,
            command.options.flat,
            command.options.allowPlaintextSecrets,
          );
        }
        break;
      case "check":
        await checkEnvironments(process.cwd(), command.options.projects);
        break;
      case "diff":
        if (
          await diffEnvironments(
            command.args[0],
            command.args[1],
            process.cwd(),
            command.options.projects,
          )
        ) {
          process.exitCode = 1;
        }
        break;
      case "manifest":
        await printEnvironmentManifest(
          command.args[0],
          process.cwd(),
          command.options.projects,
          command.options.allowPlaintextSecrets,
        );
        break;
      case "kubernetes":
        await printKubernetesResources(
          command.args[0],
          process.cwd(),
          command.options.projects,
          command.options.allowPlaintextSecrets,
          command.options.only,
          command.options.namespace,
        );
        break;
      case "exec":
        process.exitCode = await executeWithEnvironment(
          command.args[0],
          command.args.slice(2),
          process.cwd(),
          command.options.projects,
          command.options.allowPlaintextSecrets,
        );
        break;
      case "list":
        await printProjects(process.cwd());
        break;
      case "init":
        await runInit(command.options.cwd, command.options.dryRun);
        break;
    }
  } catch (error) {
    console.error(
      "Error:",
      error instanceof Error ? error.message : String(error),
    );
    process.exit(1);
  }
}
