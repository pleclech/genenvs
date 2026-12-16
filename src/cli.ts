import { watch } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Glob } from "bun";
import { printDiffContent, printUnifiedHunkDiff } from "./diff";
import { escapeCommentControlCharacters, quoteEnvString } from "./env";
import { parseDotEnv, runImport } from "./import";
import { runInit } from "./init";
import { generateEnv, renderEnv, validateDestinationPath } from "./render";
import { getSchemaDescriptions } from "./schema";
import {
  getSecretValue,
  hasMissingSecret,
  isMissingSecret,
  setSecretOverrides,
} from "./secrets";
import type {
  ExportEnv,
  ExportEnvSchema,
  GenerateEnvByNameOptions,
  RenderedEnvVariable,
  SecretRenderPolicy,
} from "./types";
import { serializeYamlObject } from "./yaml";

export const VERSION = "2.4.1";

export function isCompiledBinaryEntryPath(
  entryPath: string | undefined = process.argv[1],
): boolean {
  return Boolean(
    entryPath &&
      (entryPath.startsWith("/$bunfs/") ||
        entryPath.startsWith("B:/~BUN/") ||
        entryPath.startsWith("B:\\~BUN\\")),
  );
}

const INITIAL_SCRIPT_PATH =
  process.argv[1] && !isCompiledBinaryEntryPath(process.argv[1])
    ? path.resolve(process.argv[1])
    : undefined;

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

function snapshotEnvironmentConfig(
  source: ExportEnv<ExportEnvSchema>,
): ExportEnv<ExportEnvSchema> {
  const clonedPaths = source.paths.map((config) => ({
    ...config,
    dirs: [...config.dirs],
    keys: [...config.keys],
  }));
  const snapshot: ExportEnv<ExportEnvSchema> = {
    env: source.env,
    paths: clonedPaths,
    withEnv(nextEnv: ExportEnvSchema) {
      return snapshotEnvironmentConfig({
        ...snapshot,
        env: nextEnv,
      });
    },
    setEnv(env: ExportEnvSchema) {
      snapshot.env = env;
    },
  };
  return snapshot;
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

    const snapshot = snapshotEnvironmentConfig(importedConfig);
    loadedEnvironmentConfigs.set(modPath, snapshot);
    envConfig = snapshot;
  }

  return { config: envConfig, modulePath: modPath };
}

export async function generateEnvByName(
  options: GenerateEnvByNameOptions,
): Promise<void>;
/**
 * @deprecated Pass an options object (`generateEnvByName(options)`) instead.
 */
export async function generateEnvByName(
  dryRun: boolean,
  envName: string,
  baseDir: string,
  noEnvComments: boolean,
  projects?: string[],
  flat?: boolean,
  allowPlaintextSecrets?: boolean,
): Promise<void>;
export async function generateEnvByName(
  dryRunOrOptions: boolean | GenerateEnvByNameOptions,
  maybeEnvName?: string,
  maybeBaseDir?: string,
  maybeNoEnvComments = false,
  maybeProjects?: string[],
  maybeFlat = false,
  maybeAllowPlaintextSecrets = false,
): Promise<void> {
  const options: GenerateEnvByNameOptions =
    typeof dryRunOrOptions === "object" && dryRunOrOptions !== null
      ? dryRunOrOptions
      : {
          dryRun: dryRunOrOptions,
          envName: maybeEnvName as string,
          outputRoot: maybeBaseDir as string,
          noEnvComments: maybeNoEnvComments,
          projects: maybeProjects,
          flat: maybeFlat,
          allowPlaintextSecrets: maybeAllowPlaintextSecrets,
        };
  const { config, modulePath } = await loadEnvironmentConfig(
    options.envName,
    options.cwd,
  );

  return await generateEnv(config, {
    dryRun: options.dryRun,
    envName: options.envName,
    fileIndent: "  ",
    sourceModulePath: modulePath,
    outputRoot: options.outputRoot,
    noEnvComments: options.noEnvComments,
    projects: options.projects,
    flat: options.flat,
    allowPlaintextSecrets: options.allowPlaintextSecrets,
  });
}

type KubernetesResourceFilter =
  | "all"
  | "configmap"
  | "secret"
  | "external-secret"
  | "gitops";
type KubernetesSecretStoreKind = "ClusterSecretStore" | "SecretStore";
type DocsFormat = "md" | "env-example" | "json-schema";

const KUBERNETES_NAMESPACE_PATTERN = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const KUBERNETES_SUBDOMAIN_PATTERN =
  /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/;
const VALUE_OPTIONS = new Set([
  "--cwd",
  "--project",
  "--rebase",
  "--only",
  "--namespace",
  "--secret-store",
  "--secret-store-kind",
  "--remote-key-prefix",
  "--format",
  "--secrets-json",
  "--secrets-yaml",
  "--secrets-env",
  "--extract-secrets-yaml",
]);

type CliOptions = {
  allowPlaintextSecrets: boolean;
  dryRun: boolean;
  disk: boolean;
  all: boolean;
  verify: boolean;
  watch: boolean;
  cwd: string;
  cwdExplicit: boolean;
  noEnvComments: boolean;
  projects?: string[];
  rebase?: string;
  flat: boolean;
  only?: KubernetesResourceFilter;
  namespace?: string;
  secretStore?: string;
  secretStoreKind?: KubernetesSecretStoreKind;
  remoteKeyPrefix?: string;
  format?: DocsFormat;
  secretsJson?: string;
  secretsYaml?: string;
  secretsEnv?: string;
  extractSecretsYaml?: string;
};

type CliCommand =
  | {
      name: "generate";
      description: string;
      options: CliOptions;
      args: string[];
    }
  | { name: "help"; description: string; options: CliOptions; args: string[] }
  | {
      name: "version";
      description: string;
      options: CliOptions;
      args: string[];
    }
  | { name: "check"; description: string; options: CliOptions; args: string[] }
  | { name: "diff"; description: string; options: CliOptions; args: string[] }
  | {
      name: "explain";
      description: string;
      options: CliOptions;
      args: string[];
    }
  | { name: "docs"; description: string; options: CliOptions; args: string[] }
  | {
      name: "secrets";
      description: string;
      options: CliOptions;
      args: string[];
    }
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
  | { name: "init"; description: string; options: CliOptions; args: string[] }
  | {
      name: "import";
      description: string;
      options: CliOptions;
      args: string[];
    };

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
  secretStore = "default",
  secretStoreKind: KubernetesSecretStoreKind = "ClusterSecretStore",
  remoteKeyPrefix?: string,
): Promise<void> {
  const secretsPolicy: SecretRenderPolicy =
    only === "configmap" || only === "external-secret" || only === "gitops"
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
  const normalizedPrefix = remoteKeyPrefix
    ? remoteKeyPrefix.replace(/\/+$/, "")
    : undefined;

  for (const [project, variables] of Array.from(
    variablesByProject.entries(),
  ).sort(([left], [right]) => left.localeCompare(right))) {
    const publicData = Object.create(null) as Record<string, string>;
    const secretData = Object.create(null) as Record<string, string>;
    const secretVariables: RenderedEnvVariable[] = [];
    for (const variable of Array.from(variables.values()).sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(variable.name)) {
        throw new Error(
          `${envName}: ENV key <${variable.name}> is not valid for Kubernetes`,
        );
      }
      if (variable.secret) {
        secretData[variable.name] = variable.value;
        secretVariables.push(variable);
      } else {
        publicData[variable.name] = variable.value;
      }
    }

    const name = kubernetesResourceName(project, envName);
    if (
      only !== "secret" &&
      only !== "external-secret" &&
      Object.keys(publicData).length > 0
    ) {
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
    if (
      (only === "external-secret" || only === "gitops") &&
      secretVariables.length > 0
    ) {
      const secretName = `${name.slice(0, 55).replace(/-+$/g, "")}-secrets`;
      if (resourceNames.has(secretName)) {
        throw new Error(
          `${envName}: multiple resources resolve to Kubernetes name <${secretName}>`,
        );
      }
      resourceNames.add(secretName);
      resources.push({
        apiVersion: "external-secrets.io/v1",
        kind: "ExternalSecret",
        metadata: namespace
          ? { name: secretName, namespace }
          : { name: secretName },
        spec: {
          secretStoreRef: {
            name: secretStore,
            kind: secretStoreKind,
          },
          target: {
            name: secretName,
          },
          data: secretVariables.map((variable) => ({
            secretKey: variable.name,
            remoteRef: {
              key: normalizedPrefix
                ? `${normalizedPrefix}/${variable.sourceEnv ?? variable.name}`
                : `${envName}/${project}/${variable.sourceEnv ?? variable.name}`,
            },
          })),
        },
      });
    } else if (
      (only === "all" || only === "secret") &&
      Object.keys(secretData).length > 0
    ) {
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
      `${envName}: selected projects do not define any Kubernetes ${
        only === "configmap"
          ? "ConfigMap "
          : only === "secret"
            ? "Secret "
            : only === "external-secret"
              ? "ExternalSecret "
              : only === "gitops"
                ? "ConfigMap or ExternalSecret "
                : ""
      }resources`,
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
  execCwd = baseDir,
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
    cwd: execCwd,
    env: childEnv,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  setSecretOverrides(null);
  const forwardSignal = (signal: NodeJS.Signals) => {
    try {
      child.kill(signal);
    } catch {
      // Child already exited
    }
  };
  const onSigint = () => forwardSignal("SIGINT");
  const onSigterm = () => forwardSignal("SIGTERM");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  try {
    return await child.exited;
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
  }
}

function stripGeneratedTimestampHeader(content: string): string {
  return content.replace(
    /^(?:# |\/\/ )file generated on: [^\n]+ - do not edit all modification will be lost !\r?\n/,
    "",
  );
}

function hasClosingQuote(segment: string, quoteChar: string): boolean {
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quoteChar !== "'" && ch === "\\") {
      i++;
      continue;
    }
    if (ch === quoteChar) return true;
  }
  return false;
}

function redactEnvDiskSecrets(
  content: string,
  secretVarNames: ReadonlySet<string>,
): string {
  if (secretVarNames.size === 0) return content;

  const lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const output: string[] = [];
  let multilineQuote: string | null = null;

  for (const rawLine of lines) {
    const lineEnding = rawLine.endsWith("\r\n")
      ? "\r\n"
      : rawLine.endsWith("\n")
        ? "\n"
        : "";
    const lineBody = rawLine.slice(0, rawLine.length - lineEnding.length);

    if (multilineQuote !== null) {
      if (hasClosingQuote(lineBody, multilineQuote)) {
        multilineQuote = null;
      }
      continue;
    }

    const match = lineBody.match(
      /^([ \t]*(?:export[ \t]+)?)([A-Za-z_][A-Za-z0-9_]*)[ \t]*=(.*)$/,
    );
    if (match && secretVarNames.has(match[2])) {
      const prefix = match[1];
      const name = match[2];
      const rhs = match[3].trimStart();
      output.push(`${prefix}${name}="[REDACTED]"${lineEnding}`);
      if (rhs.startsWith('"') || rhs.startsWith("'") || rhs.startsWith("`")) {
        const quoteChar = rhs[0];
        if (!hasClosingQuote(rhs.slice(1), quoteChar)) {
          multilineQuote = quoteChar;
        }
      }
      continue;
    }

    output.push(rawLine);
  }

  return output.join("");
}

async function diffEnvironmentAgainstDisk(
  envName: string,
  baseDir: string,
  outputRoot: string,
  projects?: readonly string[],
  noEnvComments = false,
  flat = false,
): Promise<boolean> {
  const loaded = await loadEnvironmentForCli(envName, baseDir);

  let renderedFiles: ReturnType<typeof renderEnv>;
  try {
    renderedFiles = renderEnv(loaded.config, {
      fileIndent: "  ",
      flat,
      generatedAt: new Date(0),
      noEnvComments,
      outputRoot,
      projects,
      secrets: "redact",
      sourceModulePath: loaded.modulePath,
    });
  } catch (error) {
    throw new Error(
      `${envName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const sortedArtifacts = [...renderedFiles]
    .map((artifact) => ({
      ...artifact,
      relPath: path
        .relative(outputRoot, artifact.path)
        .split(path.sep)
        .join("/"),
    }))
    .sort((left, right) => left.relPath.localeCompare(right.relPath));

  const preparedDiffs: Array<{
    relPath: string;
    diskContent: string | undefined;
    renderedContent: string;
  }> = [];

  for (const artifact of sortedArtifacts) {
    await validateDestinationPath(outputRoot, artifact.path);

    let rawDiskContent: string | undefined;
    try {
      rawDiskContent = await readFile(artifact.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    if (artifact.hasSecrets && rawDiskContent !== undefined) {
      if (artifact.format === "env") {
        const secretVarNames = new Set(
          (artifact.variables ?? [])
            .filter((variable) => variable.secret)
            .map((variable) => variable.name),
        );
        rawDiskContent = redactEnvDiskSecrets(rawDiskContent, secretVarNames);
      } else {
        throw new Error(
          `${envName}: cannot diff secret-bearing ${artifact.format} file <${artifact.relPath}> against disk without risking secret exposure`,
        );
      }
    }

    const diskContent =
      rawDiskContent === undefined
        ? undefined
        : stripGeneratedTimestampHeader(rawDiskContent);
    const renderedContent = stripGeneratedTimestampHeader(artifact.content);
    if (diskContent === renderedContent) continue;

    preparedDiffs.push({
      relPath: artifact.relPath,
      diskContent,
      renderedContent,
    });
  }

  for (const diff of preparedDiffs) {
    console.log(
      `--- ${diff.diskContent === undefined ? "/dev/null" : `disk:${diff.relPath}`}`,
    );
    console.log(`+++ ${envName}:${diff.relPath}`);
    if (diff.diskContent !== undefined) {
      printUnifiedHunkDiff(diff.diskContent, diff.renderedContent);
    } else {
      printDiffContent("+", diff.renderedContent);
    }
  }

  return preparedDiffs.length > 0;
}

async function scanEnvironmentNames(
  baseDir: string,
  includeBase: boolean,
  includeOverrides = true,
): Promise<string[]> {
  const glob = new Glob("*.env.ts");
  const environmentNames: string[] = [];
  for await (const file of glob.scan(baseDir)) {
    const envName = file.replace(/\.env\.ts$/, "");
    if (!includeBase && envName === "base") continue;
    if (!includeOverrides && envName.endsWith(".override")) continue;
    environmentNames.push(envName);
  }
  environmentNames.sort((left, right) => left.localeCompare(right));
  return environmentNames;
}

async function diffAllEnvironmentsAgainstDisk(
  baseDir: string,
  outputRoot: string,
  projects?: readonly string[],
  noEnvComments = false,
  flat = false,
): Promise<boolean> {
  const environmentNames = await scanEnvironmentNames(baseDir, false, false);
  if (environmentNames.length === 0) {
    throw new Error(`No environment files found in ${baseDir}`);
  }

  let anyDrifted = false;
  for (const envName of environmentNames) {
    const drifted = await diffEnvironmentAgainstDisk(
      envName,
      baseDir,
      outputRoot,
      projects,
      noEnvComments,
      flat,
    );
    if (drifted) {
      anyDrifted = true;
    }
  }
  return anyDrifted;
}

function readDotPathValue(
  root: unknown,
  dotPath: string,
): { found: boolean; value: unknown } {
  if (!dotPath) return { found: false, value: undefined };
  const segments = dotPath.split(".");
  let current: unknown = root;
  for (const segment of segments) {
    if (
      ["__proto__", "constructor", "prototype", "$schema"].includes(segment) ||
      current === null ||
      typeof current !== "object" ||
      !Object.hasOwn(current, segment)
    ) {
      return { found: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { found: true, value: current };
}

function formatSafeExplainValue(value: unknown): string {
  if (hasMissingSecret(value)) return "[REDACTED]";
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  }
  if (typeof value === "string") return value;
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  try {
    return JSON.stringify(value) ?? "[unserializable]";
  } catch {
    return "[unserializable]";
  }
}

function schemaPathToEnvName(
  schemaPath: string,
  stripPrefix?: string,
  prefix?: string,
): string {
  const pathSegments = schemaPath.split(".");
  const stripSegments = stripPrefix
    ? stripPrefix.replace(/^\.+/, "").split(".").filter(Boolean)
    : undefined;
  const effectiveSegments =
    stripSegments &&
    stripSegments.length > 0 &&
    pathSegments.length > stripSegments.length &&
    stripSegments.every((seg, idx) => pathSegments[idx] === seg)
      ? pathSegments.slice(stripSegments.length)
      : pathSegments;
  return `${prefix ? `${prefix}_` : ""}${effectiveSegments.join("_")}`.toUpperCase();
}

function collectLeafDotPaths(
  value: unknown,
  parentPath = "",
  out: string[] = [],
  seen: Set<object> = new Set(),
): string[] {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  ) {
    if (seen.has(value)) return out;
    const entries = Object.entries(value).filter(
      ([key]) =>
        !["__proto__", "constructor", "prototype", "$schema"].includes(key),
    );
    if (entries.length > 0) {
      seen.add(value);
      try {
        for (const [key, child] of entries) {
          const nextPath = parentPath ? `${parentPath}.${key}` : key;
          collectLeafDotPaths(child, nextPath, out, seen);
        }
      } finally {
        seen.delete(value);
      }
      return out;
    }
  }
  if (parentPath) {
    out.push(parentPath);
  }
  return out;
}

function formatSecretSourceStatus(sourceEnv: string): string {
  const secretValue = getSecretValue(sourceEnv);
  const status =
    secretValue !== undefined && secretValue !== "" ? "set" : "unset";
  return `${sourceEnv} (${status})`;
}

async function explainEnvironmentKey(
  envName: string,
  query: string,
  baseDir: string,
  projects?: readonly string[],
): Promise<void> {
  const loaded = await loadEnvironmentForCli(envName, baseDir);
  let renderedFiles: ReturnType<typeof renderEnv>;
  try {
    renderedFiles = renderEnv(loaded.config, {
      fileIndent: "  ",
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot: baseDir,
      projects,
      secrets: "redact",
      sourceModulePath: loaded.modulePath,
    });
  } catch (error) {
    throw new Error(
      `${envName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const renderedByPath = new Map<string, (typeof renderedFiles)[number]>();
  for (const artifact of renderedFiles) {
    renderedByPath.set(path.resolve(artifact.path), artifact);
  }

  const envMatches: Array<{
    project: string;
    relPath: string;
    value: string;
    secret: boolean;
    sourceEnv?: string;
    description?: string;
    schemaPath?: string;
  }> = [];

  const descriptions = getSchemaDescriptions(loaded.config.env.$schema);
  const cleanQuery = query.replace(/^\.+/, "");
  const leafDotPaths = collectLeafDotPaths(loaded.config.env);
  const projectFilter =
    projects && projects.length > 0 ? new Set(projects) : null;

  const matchedExportEntriesByPath = new Map<
    string,
    { stripPrefix?: string; prefix?: string; cleanKeys: string[] }
  >();
  for (const exportEntry of loaded.config.paths) {
    const project = exportEntry.project ?? "default";
    if (projectFilter && !projectFilter.has(project)) continue;
    const cleanKeys = exportEntry.keys.map((rawKey) =>
      rawKey.replace(/^\.+/, ""),
    );
    const fileNames = [exportEntry.file, ...(exportEntry.files ?? [])];
    for (const dir of exportEntry.dirs) {
      for (const fileName of fileNames) {
        const absPath = path.resolve(baseDir, dir, fileName);
        if (!matchedExportEntriesByPath.has(absPath)) {
          matchedExportEntriesByPath.set(absPath, {
            stripPrefix: exportEntry.stripPrefix,
            prefix: exportEntry.prefix,
            cleanKeys,
          });
        }
      }
    }
  }

  for (const artifact of renderedFiles) {
    if (artifact.format !== "env") continue;
    const relPath = path
      .relative(baseDir, artifact.path)
      .split(path.sep)
      .join("/");
    const entryMeta = matchedExportEntriesByPath.get(
      path.resolve(artifact.path),
    );
    for (const variable of artifact.variables ?? []) {
      if (variable.name === query) {
        const resolvedSchemaPath = entryMeta
          ? leafDotPaths.find(
              (leafPath) =>
                entryMeta.cleanKeys.some(
                  (cleanKey) =>
                    leafPath === cleanKey ||
                    leafPath.startsWith(`${cleanKey}.`),
                ) &&
                schemaPathToEnvName(
                  leafPath,
                  entryMeta.stripPrefix,
                  entryMeta.prefix,
                ) === variable.name,
            )
          : undefined;
        envMatches.push({
          project: artifact.project,
          relPath,
          value: variable.secret ? "[REDACTED]" : variable.value,
          secret: variable.secret,
          sourceEnv: variable.sourceEnv,
          description: variable.description,
          schemaPath: resolvedSchemaPath,
        });
      }
    }
  }

  const schemaMeta = Object.hasOwn(descriptions, cleanQuery)
    ? descriptions[cleanQuery]
    : undefined;
  const dotLookup = readDotPathValue(loaded.config.env, cleanQuery);

  let isSecretPath = Boolean(schemaMeta?.secret);
  let inheritedSourceEnv = schemaMeta?.sourceEnv;
  if (!isSecretPath && cleanQuery) {
    const parts = cleanQuery.split(".");
    for (let i = parts.length; i >= 1; i--) {
      const candidate = parts.slice(0, i).join(".");
      const candidateMeta = Object.hasOwn(descriptions, candidate)
        ? descriptions[candidate]
        : undefined;
      if (candidateMeta?.secret) {
        isSecretPath = true;
        if (!inheritedSourceEnv) inheritedSourceEnv = candidateMeta.sourceEnv;
        break;
      }
    }
  }
  const hasSecretDescendant =
    cleanQuery.length > 0 &&
    Object.entries(descriptions).some(
      ([descPath, meta]) =>
        meta.secret &&
        (descPath === cleanQuery || descPath.startsWith(`${cleanQuery}.`)),
    );

  const schemaMatched = Boolean(schemaMeta) || dotLookup.found;
  const schemaTargets: Array<{
    project: string;
    relPath: string;
    format: string;
    envVarName?: string;
  }> = [];

  if (schemaMatched) {
    const seenTargetPaths = new Set<string>();
    for (const exportEntry of loaded.config.paths) {
      const project = exportEntry.project ?? "default";
      if (projectFilter && !projectFilter.has(project)) continue;
      const keyMatches = exportEntry.keys.some((rawKey) => {
        const cleanKey = rawKey.replace(/^\.+/, "");
        return (
          cleanQuery === cleanKey ||
          cleanQuery.startsWith(`${cleanKey}.`) ||
          cleanKey.startsWith(`${cleanQuery}.`)
        );
      });
      if (!keyMatches) continue;

      const fileNames = [exportEntry.file, ...(exportEntry.files ?? [])];
      for (const dir of exportEntry.dirs) {
        for (const fileName of fileNames) {
          const absPath = path.resolve(baseDir, dir, fileName);
          if (seenTargetPaths.has(absPath)) continue;
          const artifact = renderedByPath.get(absPath);
          if (!artifact) continue;
          seenTargetPaths.add(absPath);
          let envVarName: string | undefined;
          if (artifact.format === "env") {
            const candidateEnvName = schemaPathToEnvName(
              cleanQuery,
              exportEntry.stripPrefix,
              exportEntry.prefix,
            );
            if (
              artifact.variables?.some(
                (variable) => variable.name === candidateEnvName,
              )
            ) {
              envVarName = candidateEnvName;
            }
          }
          schemaTargets.push({
            project: artifact.project,
            relPath: path
              .relative(baseDir, artifact.path)
              .split(path.sep)
              .join("/"),
            format: artifact.format,
            envVarName,
          });
        }
      }
    }
    schemaTargets.sort((left, right) =>
      `${left.project}:${left.relPath}`.localeCompare(
        `${right.project}:${right.relPath}`,
      ),
    );
  }

  if (envMatches.length === 0 && !schemaMatched) {
    throw new Error(
      `${envName}: key <${query}> not found in schema or selected projects`,
    );
  }

  console.log(`Environment: ${envName}`);
  console.log(`Query:       ${query}`);

  if (envMatches.length > 0) {
    envMatches.sort((left, right) =>
      `${left.project}:${left.relPath}`.localeCompare(
        `${right.project}:${right.relPath}`,
      ),
    );
    const first = envMatches[0];
    const uniformTargetValues = envMatches.every(
      (match) =>
        match.value === first.value &&
        match.secret === first.secret &&
        match.sourceEnv === first.sourceEnv &&
        match.description === first.description,
    );
    const resolvedSchemaPaths = Array.from(
      new Set(
        envMatches
          .map((match) => match.schemaPath)
          .filter((item): item is string => Boolean(item)),
      ),
    ).sort();

    console.log(`Env var:     ${query}`);
    if (uniformTargetValues) {
      console.log(`Value:       ${first.value}`);
      console.log(`Secret:      ${first.secret ? "yes" : "no"}`);
      if (first.sourceEnv) {
        console.log(
          `Source env:  ${formatSecretSourceStatus(first.sourceEnv)}`,
        );
      }
      if (first.description) {
        console.log(`Description: ${first.description}`);
      }
    } else {
      console.log("Value:       (varies by target)");
    }
    if (!schemaMatched && resolvedSchemaPaths.length > 0) {
      console.log(`Schema path: ${resolvedSchemaPaths.join(", ")}`);
    }
    console.log("Targets:");
    for (const match of envMatches) {
      const details: string[] = ["env"];
      if (match.schemaPath) details.push(`schema: ${match.schemaPath}`);
      if (!uniformTargetValues) {
        details.push(`value: ${match.value}`);
        details.push(`secret: ${match.secret ? "yes" : "no"}`);
        if (match.sourceEnv) {
          details.push(
            `sourceEnv: ${formatSecretSourceStatus(match.sourceEnv)}`,
          );
        }
        if (match.description) {
          details.push(`description: ${match.description}`);
        }
      }
      console.log(
        `  - ${match.project}: ${match.relPath} (${details.join(", ")})`,
      );
    }
  }

  if (schemaMatched) {
    const schemaSecret =
      isSecretPath || hasSecretDescendant || hasMissingSecret(dotLookup.value);
    const valueDisplay = schemaSecret
      ? "[REDACTED]"
      : dotLookup.found
        ? formatSafeExplainValue(dotLookup.value)
        : "(schema node)";
    console.log(`Schema path: ${cleanQuery}`);
    if (envMatches.length === 0) {
      console.log(`Value:       ${valueDisplay}`);
      console.log(`Secret:      ${schemaSecret ? "yes" : "no"}`);
      if (inheritedSourceEnv) {
        console.log(
          `Source env:  ${formatSecretSourceStatus(inheritedSourceEnv)}`,
        );
      }
      if (schemaMeta?.description) {
        console.log(`Description: ${schemaMeta.description}`);
      }
    }
    if (schemaTargets.length > 0) {
      console.log(envMatches.length > 0 ? "Schema targets:" : "Targets:");
      for (const target of schemaTargets) {
        const formatDetail = target.envVarName
          ? `${target.format}, var: ${target.envVarName}`
          : target.format;
        console.log(
          `  - ${target.project}: ${target.relPath} (${formatDetail})`,
        );
      }
    } else if (envMatches.length === 0) {
      console.log("Targets:     (not exported in selected projects)");
    }
  }
}

function escapeMarkdownCell(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ");
}

function sanitizeJsonSchemaNode(
  node: unknown,
  descriptions: Readonly<
    Record<string, { description: string; secret: boolean; sourceEnv?: string }>
  >,
  currentPath: string,
  inSecret: boolean,
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) =>
      sanitizeJsonSchemaNode(item, descriptions, currentPath, inSecret),
    );
  }
  if (!node || typeof node !== "object") {
    return node;
  }

  const record = node as Record<string, unknown>;
  const meta = currentPath ? descriptions[currentPath] : undefined;
  const isSecret =
    inSecret || meta?.secret === true || isMissingSecret(record.default);
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(record)) {
    if ((key === "default" || key === "examples") && isSecret) {
      continue;
    }
    if (
      (key === "$defs" || key === "definitions") &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const nextDefs: Record<string, unknown> = {};
      for (const [defKey, defSchema] of Object.entries(
        value as Record<string, unknown>,
      )) {
        nextDefs[defKey] = sanitizeJsonSchemaNode(
          defSchema,
          descriptions,
          "",
          isSecret,
        );
      }
      out[key] = nextDefs;
      continue;
    }
    if (
      key === "properties" &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const nextProps: Record<string, unknown> = {};
      for (const [propKey, propSchema] of Object.entries(
        value as Record<string, unknown>,
      )) {
        const nextPath = currentPath ? `${currentPath}.${propKey}` : propKey;
        nextProps[propKey] = sanitizeJsonSchemaNode(
          propSchema,
          descriptions,
          nextPath,
          isSecret,
        );
      }
      out.properties = nextProps;
      continue;
    }
    if (
      key === "items" ||
      key === "additionalProperties" ||
      key === "anyOf" ||
      key === "oneOf" ||
      key === "allOf" ||
      key === "prefixItems"
    ) {
      out[key] = sanitizeJsonSchemaNode(
        value,
        descriptions,
        currentPath,
        isSecret,
      );
      continue;
    }
    out[key] = value;
  }

  if (isSecret) {
    out.writeOnly = true;
    if (meta?.sourceEnv) {
      out["x-source-env"] = meta.sourceEnv;
    }
  }

  return out;
}

async function printEnvironmentDocs(
  envName: string,
  baseDir: string,
  projects?: readonly string[],
  format: DocsFormat = "md",
): Promise<void> {
  if (format === "json-schema") {
    const loaded = await loadEnvironmentForCli(envName, baseDir);
    if (typeof loaded.config.env.$schema.toJsonSchema !== "function") {
      throw new Error(`${envName}: schema does not support JSON Schema export`);
    }
    const descriptions = getSchemaDescriptions(loaded.config.env.$schema);
    const rawSchema = loaded.config.env.$schema.toJsonSchema({
      fallback: (ctx) => ctx.base,
    });
    const sanitized = sanitizeJsonSchemaNode(
      rawSchema,
      descriptions,
      "",
      false,
    );
    console.log(JSON.stringify(sanitized, null, 2));
    return;
  }

  const variablesByProject = await renderEnvironmentVariables(
    envName,
    baseDir,
    projects,
    "redact",
  );
  const sortedProjects = Array.from(variablesByProject.entries()).sort(
    ([left], [right]) => left.localeCompare(right),
  );

  if (format === "env-example") {
    const lines: string[] = [];
    const multiProject = sortedProjects.length > 1;
    for (const [
      projectIndex,
      [project, variables],
    ] of sortedProjects.entries()) {
      if (multiProject) {
        if (projectIndex > 0) lines.push("");
        lines.push(`# [${project}]`);
      }
      const sortedVariables = Array.from(variables.values()).sort(
        (left, right) => left.name.localeCompare(right.name),
      );
      for (const variable of sortedVariables) {
        if (variable.description) {
          for (const descLine of variable.description.split(
            /\r\n|[\n\r\u2028\u2029]/,
          )) {
            lines.push(`# ${escapeCommentControlCharacters(descLine)}`);
          }
        }
        if (variable.secret) {
          lines.push(
            variable.sourceEnv
              ? `# Secret (source: ${variable.sourceEnv})`
              : "# Secret",
          );
          lines.push(`${variable.name}=`);
        } else {
          const formattedValue = /[\r\n\s#$"'`\\]/.test(variable.value)
            ? quoteEnvString(variable.value)
            : variable.value;
          lines.push(`${variable.name}=${formattedValue}`);
        }
      }
    }
    console.log(lines.join("\n"));
    return;
  }

  console.log(
    "| Project | Variable | Default / Example | Secret | Source Env | Description |",
  );
  console.log("| --- | --- | --- | --- | --- | --- |");
  for (const [project, variables] of sortedProjects) {
    const sortedVariables = Array.from(variables.values()).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const variable of sortedVariables) {
      const valueCell = variable.secret
        ? "[REDACTED]"
        : escapeMarkdownCell(variable.value);
      console.log(
        `| ${escapeMarkdownCell(project)} | \`${escapeMarkdownCell(variable.name)}\` | ${valueCell} | ${variable.secret ? "yes" : "no"} | ${variable.sourceEnv ? escapeMarkdownCell(variable.sourceEnv) : ""} | ${variable.description ? escapeMarkdownCell(variable.description) : ""} |`,
      );
    }
  }
}

const SECRET_VALUE_FLAGS = [
  "--secrets-json",
  "--secrets-yaml",
  "--secrets-env",
] as const;

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolveSecretsFilePath(
  source: string,
  callerCwd: string,
  moduleCwd: string,
): Promise<string> {
  if (path.isAbsolute(source)) {
    return source;
  }
  const fromCaller = path.resolve(callerCwd, source);
  if (await pathExists(fromCaller)) {
    return fromCaller;
  }
  if (callerCwd !== moduleCwd) {
    const fromModule = path.resolve(moduleCwd, source);
    if (await pathExists(fromModule)) {
      return fromModule;
    }
  }
  return fromCaller;
}

async function loadSecretsInput(
  kind: "json" | "yaml" | "env",
  source: string,
  callerCwd = process.cwd(),
  moduleCwd = callerCwd,
): Promise<Map<string, string>> {
  let rawText: string;
  if (source === "-") {
    rawText = await new Response(Bun.stdin.stream()).text();
  } else {
    const resolvedPath = await resolveSecretsFilePath(
      source,
      callerCwd,
      moduleCwd,
    );
    rawText = await readFile(resolvedPath, "utf8");
  }
  if (rawText.startsWith("\uFEFF")) {
    rawText = rawText.slice(1);
  }

  if (kind === "env") {
    let entries: ReturnType<typeof parseDotEnv>;
    try {
      entries = parseDotEnv(rawText);
    } catch {
      throw new Error("failed to parse ENV secrets input");
    }
    const secrets = new Map<string, string>();
    for (const entry of entries) {
      secrets.set(entry.key, entry.value);
    }
    return secrets;
  }

  let parsed: unknown;
  try {
    parsed = kind === "json" ? JSON.parse(rawText) : Bun.YAML.parse(rawText);
  } catch {
    throw new Error(`failed to parse ${kind.toUpperCase()} secrets input`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `${kind.toUpperCase()} secrets input must be a key/value object`,
    );
  }

  const secrets = new Map<string, string>();
  for (const [key, value] of Object.entries(parsed)) {
    if (["__proto__", "constructor", "prototype"].includes(key)) {
      throw new Error(`unsafe secret key <${key}>`);
    }
    if (
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    ) {
      throw new Error(
        `secret key <${key}> must be a scalar string, number, or boolean`,
      );
    }
    secrets.set(key, String(value));
  }
  return secrets;
}

async function printEnvironmentSecrets(
  envName: string,
  baseDir: string,
  projects: readonly string[] | undefined,
  verify: boolean,
): Promise<void> {
  const loaded = await loadEnvironmentForCli(envName, baseDir);
  let renderedFiles: ReturnType<typeof renderEnv>;
  try {
    renderedFiles = renderEnv(loaded.config, {
      fileIndent: "  ",
      generatedAt: new Date(0),
      noEnvComments: true,
      outputRoot: baseDir,
      projects,
      secrets: "redact",
      sourceModulePath: loaded.modulePath,
    });
  } catch (error) {
    throw new Error(
      `${envName}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const inventory = new Map<
    string,
    {
      key: string;
      sourceEnv?: string;
      projects: Set<string>;
      descriptions: Set<string>;
    }
  >();

  const recordSecret = (
    key: string,
    project: string,
    sourceEnv?: string,
    description?: string,
  ) => {
    const id = sourceEnv ?? key;
    const entry = inventory.get(id) ?? {
      key: id,
      sourceEnv,
      projects: new Set<string>(),
      descriptions: new Set<string>(),
    };
    if (sourceEnv && !entry.sourceEnv) entry.sourceEnv = sourceEnv;
    entry.projects.add(project);
    if (description) entry.descriptions.add(description);
    inventory.set(id, entry);
  };

  for (const artifact of renderedFiles) {
    if (artifact.format === "env") {
      for (const variable of artifact.variables ?? []) {
        if (!variable.secret) continue;
        recordSecret(
          variable.name,
          artifact.project,
          variable.sourceEnv,
          variable.description,
        );
      }
    }
  }

  const descriptions = getSchemaDescriptions(loaded.config.env.$schema);
  const projectFilter =
    projects && projects.length > 0 ? new Set(projects) : null;
  for (const exportEntry of loaded.config.paths) {
    const project = exportEntry.project ?? "default";
    if (projectFilter && !projectFilter.has(project)) continue;
    const fileExt =
      path.extname(exportEntry.file) || path.basename(exportEntry.file);
    if (fileExt === ".env") continue;

    for (const rawKey of exportEntry.keys) {
      const cleanKey = rawKey.replace(/^\.+/, "");
      for (const [descPath, meta] of Object.entries(descriptions)) {
        if (!meta.secret) continue;
        if (
          descPath === cleanKey ||
          descPath.startsWith(`${cleanKey}.`) ||
          cleanKey.startsWith(`${descPath}.`)
        ) {
          recordSecret(
            descPath,
            project,
            meta.sourceEnv,
            meta.description || undefined,
          );
        }
      }
    }
  }

  const sorted = Array.from(inventory.values()).sort((a, b) =>
    a.key.localeCompare(b.key),
  );
  if (sorted.length === 0) {
    console.log(`No secret fields defined for ${envName}`);
    return;
  }

  if (!verify) {
    for (const entry of sorted) {
      const projectList = Array.from(entry.projects).sort().join(", ");
      const desc = Array.from(entry.descriptions).join("; ");
      console.log(
        `${entry.key}  (projects: ${projectList})${desc ? `  ${desc}` : ""}`,
      );
    }
    return;
  }

  const missing: string[] = [];
  for (const entry of sorted) {
    if (!entry.sourceEnv) {
      console.log(`- ${entry.key} (inline secret without sourceEnv)`);
      continue;
    }
    const val = getSecretValue(entry.sourceEnv);
    if (val !== undefined && val !== "") {
      console.log(`✓ ${entry.sourceEnv}`);
    } else {
      console.log(`✗ ${entry.sourceEnv} (missing)`);
      missing.push(entry.sourceEnv);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `${envName}: missing ${missing.length} required secret environment variable(s): ${missing.join(", ")}`,
    );
  }
}

async function watchAndGenerate(
  rawArgs: readonly string[],
  baseDir: string,
  callerCwd = baseDir,
  rebaseBaseDir = baseDir,
): Promise<number> {
  const childArgs: string[] = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === "--watch") continue;
    if (arg === "--cwd") {
      i++;
      continue;
    }
    if (arg.startsWith("--cwd=")) continue;
    if (arg === "--rebase") {
      childArgs.push(arg);
      if (i + 1 < rawArgs.length) {
        childArgs.push(path.resolve(rebaseBaseDir, rawArgs[++i]));
      }
      continue;
    }
    if (arg.startsWith("--rebase=")) {
      const value = arg.slice("--rebase=".length);
      childArgs.push(`--rebase=${path.resolve(rebaseBaseDir, value)}`);
      continue;
    }
    if (
      SECRET_VALUE_FLAGS.includes(arg as (typeof SECRET_VALUE_FLAGS)[number])
    ) {
      childArgs.push(arg);
      if (i + 1 < rawArgs.length) {
        const value = rawArgs[++i];
        childArgs.push(
          value === "-"
            ? value
            : await resolveSecretsFilePath(value, callerCwd, baseDir),
        );
      }
      continue;
    }
    const secretEqFlag = SECRET_VALUE_FLAGS.find((flag) =>
      arg.startsWith(`${flag}=`),
    );
    if (secretEqFlag) {
      const value = arg.slice(secretEqFlag.length + 1);
      const resolvedValue =
        value === "-"
          ? value
          : await resolveSecretsFilePath(value, callerCwd, baseDir);
      childArgs.push(`${secretEqFlag}=${resolvedValue}`);
      continue;
    }
    childArgs.push(arg);
  }
  const hasExternalScript = Boolean(
    INITIAL_SCRIPT_PATH &&
      (INITIAL_SCRIPT_PATH.endsWith(".ts") ||
        INITIAL_SCRIPT_PATH.endsWith(".js") ||
        INITIAL_SCRIPT_PATH.endsWith(".mjs") ||
        INITIAL_SCRIPT_PATH.endsWith(".cjs")),
  );
  const cmd = [
    process.execPath,
    ...(hasExternalScript && INITIAL_SCRIPT_PATH ? [INITIAL_SCRIPT_PATH] : []),
    ...childArgs,
  ];

  let activeChild: ReturnType<typeof Bun.spawn> | null = null;

  const runOnce = async (): Promise<number> => {
    const child = Bun.spawn(cmd, {
      cwd: baseDir,
      env: process.env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    activeChild = child;
    try {
      return await child.exited;
    } finally {
      if (activeChild === child) {
        activeChild = null;
      }
    }
  };

  const initialExit = await runOnce();
  if (initialExit !== 0) {
    return initialExit;
  }

  return await new Promise<number>((resolve) => {
    let running = false;
    let rerunQueued = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let closed = false;

    const triggerRun = async () => {
      if (closed) return;
      if (running) {
        rerunQueued = true;
        return;
      }
      running = true;
      try {
        await runOnce();
      } finally {
        running = false;
        if (rerunQueued && !closed) {
          rerunQueued = false;
          void triggerRun();
        }
      }
    };

    const watcher = watch(baseDir, (_eventType, filename) => {
      if (typeof filename === "string" && !filename.endsWith(".env.ts")) {
        return;
      }
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void triggerRun();
      }, 100);
    });

    console.log(`Watching ${baseDir} for *.env.ts changes...`);

    const shutdown = () => {
      if (closed) return;
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      if (activeChild) {
        try {
          activeChild.kill("SIGTERM");
        } catch {
          // Child already exited
        }
      }
      watcher.close();
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      resolve(0);
    };

    watcher.on("error", (error) => {
      console.error("Watch error:", error.message);
      shutdown();
    });

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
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
  const environmentNames = await scanEnvironmentNames(baseDir, true);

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
  const environmentNames = await scanEnvironmentNames(baseDir, false);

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

const GLOBAL_HELP = `
genenvs - Environment Configuration Generator

Usage:
  genenvs [command] [options] [arguments]

Commands:
  Start & Discover:
    init [dir]             Initialize example environment files (default: ./env-examples; e.g. envs)
    import <file | name=file>...
                           Import existing .env files into base.env.ts and <env>.env.ts
    list                   List available projects and environments

  Validate & Inspect:
    check                  Validate all environment configurations
    diff <left> <right>    Compare two environments with secrets redacted
    diff <env-name> --disk Compare an environment against generated files on disk
    diff --all --disk      Compare all environments against generated files on disk
    explain <env-name> <key>
                           Trace a rendered ENV key or schema dot-path across projects
    docs <env-name>        Print variable docs (Markdown, .env.example, or JSON Schema)

  Generate & Run:
    generate <env-name>    Generate environment configuration files
    exec <env-name> -- <command...>
                           Run a command with generated .env variables in memory

  Secrets & Delivery:
    secrets <env-name>     List or verify required secret environment variables
    manifest <env-name>    Print a deterministic JSON manifest (redacted by default)
    kubernetes <env-name>  Print Kubernetes ConfigMap, Secret, and ExternalSecret YAML

  Other:
    help [command]         Show global help or help for a specific command
    version                Show version information

Options:
  Global:
    --cwd <path>           Directory containing *.env.ts modules (default: ., auto-detects ./envs)
    --project <name>       Project name to filter (comma-separated or repeatable)
    -v, --version          Print version and exit
    -h, --help             Show this help message (or 'genenvs <command> --help')

  Secrets:
    --allow-plaintext-secrets
                           Permit secret fields in generated or delivered output
    --secrets-yaml <path|->
                           Load secret key/value pairs from a YAML file or stdin (-)
    --secrets-json <path|->
                           Load secret key/value pairs from a JSON file or stdin (-)
    --secrets-env <path|-> Load secret key/value pairs from a .env file or stdin (-)
    --verify               Verify required secrets are set and non-empty (secrets only)

  Generate & Diff:
    --dry-run              Preview without writing files (generate, init, import)
    --watch                Watch *.env.ts files and regenerate on changes (generate)
    --rebase <path>        Output root for generated files or disk diff
    --flat                 Write/compare files directly under --rebase (requires --rebase)
    --no-env-comments      Omit generated headers and .env field comments
    --disk                 Compare rendered files against files on disk (diff)
    --all                  Compare every environment against disk (diff --disk)

  Kubernetes:
    --only <type>          Filter resources: all, configmap, secret, external-secret, or gitops
    --namespace <name>     Set metadata.namespace on generated resources
    --secret-store <name>  SecretStore/ClusterSecretStore name (external-secret, gitops)
    --secret-store-kind <kind>
                           ClusterSecretStore (default) or SecretStore
    --remote-key-prefix <prefix>
                           Override remoteRef.key prefix (external-secret, gitops)

  Docs & Import:
    --format <type>        Output format for docs: md (default), env-example, or json-schema
    --extract-secrets-yaml <path|->
                           Write detected secrets as 0600 YAML or stdout (-) during import

Examples:
  genenvs init
  genenvs import local=.env.local prod=.env.prod --cwd envs
  genenvs check --cwd envs
  genenvs diff local prod --cwd envs
  genenvs generate local --cwd envs --dry-run
  genenvs exec local --cwd envs --project api -- bun run dev
  genenvs secrets prod --cwd envs --verify
  genenvs kubernetes prod --cwd envs --project api --only gitops --namespace prod

Run 'genenvs <command> --help' or 'genenvs help <command>' for command-specific options and examples.
`;

const COMMAND_HELP: Record<string, string> = {
  generate: `
Usage:
  genenvs generate <env-name> [options]

Render and write configured output files (.env, .yaml/.yml, .toml, .js/.ts) for <env-name>.

Options:
  --dry-run                Preview rendered files on stdout without writing to disk
  --watch                  Watch *.env.ts files and regenerate on changes (no stdin secrets)
  --rebase <path>          Write outputs under <path>/.envs instead of --cwd
  --flat                   Write directly under --rebase <path> (requires --rebase)
  --no-env-comments        Omit generated headers and .env field comments
  --allow-plaintext-secrets
                           Permit writing secret fields (enforces 0600 mode on secret files)
  --secrets-yaml <path|->  Load secrets from a YAML file or stdin (-)
  --secrets-json <path|->  Load secrets from a JSON file or stdin (-)
  --secrets-env <path|->   Load secrets from a .env file or stdin (-)
  --project <name>         Filter to project(s) (comma-separated or repeatable)
  --cwd <path>             Directory containing *.env.ts modules (default: .)
  -h, --help               Show help for generate

Examples:
  genenvs generate local --cwd envs --dry-run
  genenvs generate local --cwd envs --watch
  genenvs generate prod --cwd envs --rebase ../dist --flat --no-env-comments
  sops exec-env envs/secrets.prod.enc.yaml 'bunx genenvs generate prod --cwd envs --allow-plaintext-secrets'
`,
  check: `
Usage:
  genenvs check [options]

Validate every *.env.ts module in --cwd against its ArkType schema, path-safety rules,
and serializers without requiring secret values.

Options:
  --project <name>         Filter to project(s) (comma-separated or repeatable)
  --cwd <path>             Directory containing *.env.ts modules (default: .)
  -h, --help               Show help for check

Examples:
  genenvs check
  genenvs check --cwd envs
  genenvs check --cwd envs --project api
`,
  diff: `
Usage:
  genenvs diff <left> <right> [options]
  genenvs diff <env-name> --disk [options]
  genenvs diff --all --disk [options]

Compare two environments in memory with secrets [REDACTED], or verify generated files on disk
have not drifted from *.env.ts definitions. Exits 0 when identical, 1 when differences exist.

Options:
  --disk                   Compare rendered output against previously generated files on disk
  --all                    Check every <env>.env.ts against disk (requires --disk)
  --rebase <path>          Compare against outputs under <path>/.envs (with --disk)
  --flat                   Compare directly under --rebase <path> (requires --rebase, --disk)
  --no-env-comments        Match outputs generated with --no-env-comments (with --disk)
  --project <name>         Filter to project(s) (comma-separated or repeatable)
  --cwd <path>             Directory containing *.env.ts modules (default: .)
  -h, --help               Show help for diff

Examples:
  genenvs diff stage prod --cwd envs
  genenvs diff prod --disk --cwd envs
  genenvs diff --all --disk --cwd envs --rebase ./dist --flat --no-env-comments
`,
  explain: `
Usage:
  genenvs explain <env-name> <key> [options]

Trace a rendered .env variable name (e.g. DB_HOST) or schema dot-path (e.g. .db.host)
across projects without printing secret values.

Options:
  --secrets-yaml <path|->  Load secrets from a YAML file or stdin (-)
  --secrets-json <path|->  Load secrets from a JSON file or stdin (-)
  --secrets-env <path|->   Load secrets from a .env file or stdin (-)
  --project <name>         Filter to project(s) (comma-separated or repeatable)
  --cwd <path>             Directory containing *.env.ts modules (default: .)
  -h, --help               Show help for explain

Examples:
  genenvs explain prod DB_HOST --cwd envs
  genenvs explain prod .db.host --cwd envs
  genenvs explain prod DB_PASS --cwd envs
`,
  docs: `
Usage:
  genenvs docs <env-name> [options]

Print environment variable documentation as a Markdown table, .env.example template, or JSON Schema.

Options:
  --format <type>          Output format: md (default), env-example, or json-schema
  --project <name>         Filter to project(s) (not allowed with --format json-schema)
  --cwd <path>             Directory containing *.env.ts modules (default: .)
  -h, --help               Show help for docs

Examples:
  genenvs docs prod --cwd envs
  genenvs docs prod --cwd envs --format env-example > .env.example
  genenvs docs prod --cwd envs --format json-schema > env.schema.json
`,
  secrets: `
Usage:
  genenvs secrets <env-name> [options]

List required secretEnv() variables for <env-name>, or verify they are set and non-empty.

Options:
  --verify                 Exit 1 if any required secret is unset or empty
  --secrets-yaml <path|->  Load secrets from a YAML file or stdin (-)
  --secrets-json <path|->  Load secrets from a JSON file or stdin (-)
  --secrets-env <path|->   Load secrets from a .env file or stdin (-)
  --project <name>         Filter to project(s) (comma-separated or repeatable)
  --cwd <path>             Directory containing *.env.ts modules (default: .)
  -h, --help               Show help for secrets

Examples:
  genenvs secrets prod --cwd envs
  genenvs secrets prod --cwd envs --verify
  sops -d envs/secrets.prod.enc.yaml | genenvs secrets prod --cwd envs --secrets-yaml - --verify
`,
  manifest: `
Usage:
  genenvs manifest <env-name> [options]

Print a deterministic JSON manifest (schemaVersion: 1) of all rendered artifacts on stdout.
Secrets are [REDACTED] unless --allow-plaintext-secrets is passed.

Options:
  --allow-plaintext-secrets
                           Include plaintext secret values in JSON output
  --secrets-yaml <path|->  Load secrets from a YAML file or stdin (-)
  --secrets-json <path|->  Load secrets from a JSON file or stdin (-)
  --secrets-env <path|->   Load secrets from a .env file or stdin (-)
  --project <name>         Filter to project(s) (comma-separated or repeatable)
  --cwd <path>             Directory containing *.env.ts modules (default: .)
  -h, --help               Show help for manifest

Examples:
  genenvs manifest prod --cwd envs
  sops exec-env envs/secrets.prod.enc.yaml 'bunx genenvs manifest prod --cwd envs --allow-plaintext-secrets'
`,
  kubernetes: `
Usage:
  genenvs kubernetes <env-name> [options]

Print Kubernetes ConfigMap, Secret, and/or ExternalSecret YAML manifests on stdout
from .env export targets in <env-name>.env.ts.

Options:
  --only <type>            Resources to emit: all (default), configmap, secret, external-secret, or gitops
  --namespace <name>       Set metadata.namespace on generated resources
  --secret-store <name>    SecretStore/ClusterSecretStore name (with external-secret or gitops)
  --secret-store-kind <kind>
                           ClusterSecretStore (default) or SecretStore (with external-secret or gitops)
  --remote-key-prefix <prefix>
                           Override remoteRef.key prefix (default: <env>/<project>)
  --allow-plaintext-secrets
                           Permit Secret YAML with plaintext stringData (all, secret)
  --secrets-yaml <path|->  Load secrets from a YAML file or stdin (-)
  --secrets-json <path|->  Load secrets from a JSON file or stdin (-)
  --secrets-env <path|->   Load secrets from a .env file or stdin (-)
  --project <name>         Filter to project(s) (comma-separated or repeatable)
  --cwd <path>             Directory containing *.env.ts modules (default: .)
  -h, --help               Show help for kubernetes

Examples:
  genenvs kubernetes prod --cwd envs --project api --only gitops --namespace prod --secret-store vault-backend
  genenvs kubernetes prod --cwd envs --project api --only configmap --namespace prod
  sops exec-env envs/secrets.prod.enc.yaml 'bunx genenvs kubernetes prod --cwd envs --project api --allow-plaintext-secrets | kubectl apply -f -'
`,
  exec: `
Usage:
  genenvs exec <env-name> [options] -- <command...>

Inject rendered .env variables from <env-name>.env.ts into a child process in memory
without writing files to disk. Forwards SIGINT/SIGTERM and returns the child exit code.

Options:
  --allow-plaintext-secrets
                           Permit injecting secret fields into the child process
  --secrets-yaml <path|->  Load secrets from a YAML file or stdin (-)
  --secrets-json <path|->  Load secrets from a JSON file or stdin (-)
  --secrets-env <path|->   Load secrets from a .env file or stdin (-)
  --project <name>         Filter to project(s) (comma-separated or repeatable)
  --cwd <path>             Directory containing *.env.ts modules (default: .)
  -h, --help               Show help for exec

Examples:
  genenvs exec local --cwd envs -- bun run dev
  genenvs exec prod --cwd envs --project api --secrets-yaml .secrets.prod.yaml --allow-plaintext-secrets -- bun run start
  sops -d envs/secrets.prod.enc.yaml | genenvs exec prod --cwd envs --secrets-yaml - --allow-plaintext-secrets -- ./server
`,
  init: `
Usage:
  genenvs init [dir] [options]

Scaffold a 4-file starter setup (base.env.ts, local.env.ts, prod.env.ts, README.md)
in <cwd>/<dir> (default: ./env-examples; use "genenvs init envs" to scaffold ./envs).
Fails safely without overwriting if files already exist.

Options:
  --dry-run                Preview what would be created without writing files
  --cwd <path>             Base directory for [dir] (default: .)
  -h, --help               Show help for init

Examples:
  genenvs init
  genenvs init envs
  genenvs init --dry-run
  genenvs init --cwd ./packages/api
`,
  import: `
Usage:
  genenvs import <file | name=file>... [options]

Convert existing .env or .env.example files into typed base.env.ts and <env>.env.ts modules.
Automatically detects secret-looking keys/values and emits secretEnv(...) without plaintext secrets.

Options:
  --dry-run                Preview generated modules without writing files
  --extract-secrets-yaml <path|->
                           Write detected secrets as 0600 YAML or stdout (-) (single input file only)
  --project <name>         Project name for generated makeConfig (single project only)
  --cwd <path>             Output directory for generated *.env.ts files (default: .)
  -h, --help               Show help for import

Examples:
  genenvs import .env.example --cwd envs
  genenvs import local=.env.local prod=.env.prod --cwd envs --project api
  genenvs import prod=.env.prod --cwd envs --extract-secrets-yaml - | sops -e --input-type yaml --output-type yaml /dev/stdin > envs/secrets.prod.enc.yaml
`,
  list: `
Usage:
  genenvs list [options]

List all discovered <env>.env.ts environments grouped by project (skips base.env.ts).

Options:
  --cwd <path>             Directory containing *.env.ts modules (default: .)
  -h, --help               Show help for list

Examples:
  genenvs list
  genenvs list --cwd envs
`,
  version: `
Usage:
  genenvs version
  genenvs --version | -v

Print the genenvs CLI version and exit.
`,
  help: `
Usage:
  genenvs help [command]
  genenvs <command> --help | -h

Show global CLI usage or command-specific options and examples.

Examples:
  genenvs help
  genenvs help generate
  genenvs kubernetes --help
`,
};

function printHelp(topic?: string) {
  if (!topic) {
    console.log(GLOBAL_HELP);
    return;
  }
  const commandHelp = COMMAND_HELP[topic];
  if (!commandHelp) {
    throw new Error(
      `Unknown command: ${topic}\nUse 'genenvs help' to see available commands`,
    );
  }
  console.log(commandHelp);
}

function parseCliArgs(args: string[]): CliCommand {
  const projects: string[] = [];
  const options: CliOptions = {
    allowPlaintextSecrets: false,
    dryRun: false,
    disk: false,
    all: false,
    verify: false,
    watch: false,
    cwd: process.cwd(),
    cwdExplicit: false,
    noEnvComments: false,
    projects,
    flat: false,
  };
  const command = args[0];
  if (command === "--help" || command === "-h") {
    return { name: "help", description: "Show help", options, args: [] };
  }
  if (command === "--version" || command === "-v" || command === "version") {
    return { name: "version", description: "Show version", options, args: [] };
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
      case "--disk":
        options.disk = true;
        break;
      case "--all":
        options.all = true;
        break;
      case "--verify":
        options.verify = true;
        break;
      case "--watch":
        options.watch = true;
        break;
      case "--secrets-json":
        options.secretsJson = readOptionValue(
          "--secrets-json requires a file path or - for stdin",
        );
        break;
      case "--secrets-yaml":
        options.secretsYaml = readOptionValue(
          "--secrets-yaml requires a file path or - for stdin",
        );
        break;
      case "--secrets-env":
        options.secretsEnv = readOptionValue(
          "--secrets-env requires a file path or - for stdin",
        );
        break;
      case "--extract-secrets-yaml":
        options.extractSecretsYaml = readOptionValue(
          "--extract-secrets-yaml requires a file path or - for stdout",
        );
        break;
      case "--allow-plaintext-secrets":
        options.allowPlaintextSecrets = true;
        break;
      case "--cwd":
        options.cwd = readOptionValue("--cwd requires a directory path");
        options.cwdExplicit = true;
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
          "--only requires a resource type: all, configmap, secret, external-secret, or gitops",
          true,
        );
        if (
          value !== "all" &&
          value !== "configmap" &&
          value !== "secret" &&
          value !== "external-secret" &&
          value !== "gitops"
        ) {
          throw new Error(
            `--only must be one of: all, configmap, secret, external-secret, gitops (received <${value}>)`,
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
      case "--secret-store": {
        const value = readOptionValue(
          "--secret-store requires a Kubernetes SecretStore name",
          true,
        );
        if (value.length > 253 || !KUBERNETES_SUBDOMAIN_PATTERN.test(value)) {
          throw new Error(
            `invalid Kubernetes secret store <${value}>: expected lowercase DNS subdomain`,
          );
        }
        options.secretStore = value;
        break;
      }
      case "--secret-store-kind": {
        const value = readOptionValue(
          "--secret-store-kind requires ClusterSecretStore or SecretStore",
          true,
        );
        if (value !== "ClusterSecretStore" && value !== "SecretStore") {
          throw new Error(
            `--secret-store-kind must be ClusterSecretStore or SecretStore (received <${value}>)`,
          );
        }
        options.secretStoreKind = value;
        break;
      }
      case "--remote-key-prefix": {
        const value = readOptionValue(
          "--remote-key-prefix requires a non-empty prefix",
          true,
        );
        const hasControlChars = Array.from(value).some((character) => {
          const code = character.charCodeAt(0);
          return code <= 0x1f || code === 0x7f;
        });
        if (hasControlChars) {
          throw new Error(
            "--remote-key-prefix cannot contain control characters",
          );
        }
        const normalized = value.replace(/\/+$/, "");
        if (normalized.length === 0) {
          throw new Error("--remote-key-prefix requires a non-empty prefix");
        }
        options.remoteKeyPrefix = normalized;
        break;
      }
      case "--format": {
        const value = readOptionValue(
          "--format requires a format: md, env-example, or json-schema",
          true,
        );
        if (
          value !== "md" &&
          value !== "env-example" &&
          value !== "json-schema"
        ) {
          throw new Error(
            `--format must be one of: md, env-example, json-schema (received <${value}>)`,
          );
        }
        options.format = value;
        break;
      }
      case "--help":
      case "-h":
        return {
          name: "help",
          description: "Show help",
          options,
          args: command ? [command] : [],
        };
      case "--version":
      case "-v":
        return {
          name: "version",
          description: "Show version",
          options,
          args: [],
        };
      default:
        if (arg.startsWith("-")) {
          throw new Error(
            `Unknown option: ${arg}\nUse 'genenvs help' to see available options`,
          );
        }
        parsedArgs.push(arg);
    }
  }

  if (
    command !== "generate" &&
    command !== "init" &&
    command !== "import" &&
    options.dryRun
  ) {
    throw new Error(
      "--dry-run can only be used with generate, init, or import",
    );
  }

  if (
    !["generate", "manifest", "kubernetes", "exec"].includes(command) &&
    options.allowPlaintextSecrets
  ) {
    throw new Error(
      "--allow-plaintext-secrets can only be used with generate, manifest, kubernetes, or exec",
    );
  }

  if (
    ![
      "generate",
      "check",
      "diff",
      "explain",
      "docs",
      "secrets",
      "manifest",
      "kubernetes",
      "exec",
      "import",
    ].includes(command) &&
    projects.length > 0
  ) {
    throw new Error(`--project cannot be used with ${command}`);
  }

  if (command === "import" && projects.length > 1) {
    throw new Error("--project accepts a single project name with import");
  }

  if (command !== "secrets" && options.verify) {
    throw new Error("--verify can only be used with secrets");
  }

  if (command !== "generate" && options.watch) {
    throw new Error("--watch can only be used with generate");
  }

  const secretInputCount = [
    options.secretsJson,
    options.secretsYaml,
    options.secretsEnv,
  ].filter((value) => value !== undefined).length;
  if (secretInputCount > 1) {
    throw new Error(
      "--secrets-json, --secrets-yaml, and --secrets-env cannot be used together",
    );
  }

  if (
    ![
      "generate",
      "manifest",
      "kubernetes",
      "exec",
      "secrets",
      "explain",
    ].includes(command) &&
    secretInputCount > 0
  ) {
    throw new Error(
      "--secrets-json, --secrets-yaml, and --secrets-env can only be used with generate, manifest, kubernetes, exec, secrets, or explain",
    );
  }

  if (command !== "import" && options.extractSecretsYaml !== undefined) {
    throw new Error("--extract-secrets-yaml can only be used with import");
  }

  if (
    options.watch &&
    (options.secretsJson === "-" ||
      options.secretsYaml === "-" ||
      options.secretsEnv === "-")
  ) {
    throw new Error("--watch cannot be used with stdin secrets (-)");
  }

  if (
    command !== "generate" &&
    !(command === "diff" && options.disk) &&
    options.rebase !== undefined
  ) {
    throw new Error("--rebase can only be used with generate or diff --disk");
  }

  if (
    command !== "generate" &&
    !(command === "diff" && options.disk) &&
    options.noEnvComments
  ) {
    throw new Error(
      "--no-env-comments can only be used with generate or diff --disk",
    );
  }

  // Validate that --flat is only used with --rebase
  if (options.flat && !options.rebase) {
    throw new Error("--flat can only be used with --rebase");
  }

  if (command !== "diff" && options.disk) {
    throw new Error("--disk can only be used with diff");
  }

  if (!(command === "diff" && options.disk) && options.all) {
    throw new Error("--all can only be used with diff --disk");
  }

  if (command !== "docs" && options.format !== undefined) {
    throw new Error("--format can only be used with docs");
  }

  if (
    command === "docs" &&
    options.format === "json-schema" &&
    projects.length > 0
  ) {
    throw new Error("--project cannot be used with docs --format json-schema");
  }

  if (
    command !== "kubernetes" &&
    (options.only !== undefined || options.namespace !== undefined)
  ) {
    throw new Error("--only and --namespace can only be used with kubernetes");
  }

  if (
    (options.secretStore !== undefined ||
      options.secretStoreKind !== undefined ||
      options.remoteKeyPrefix !== undefined) &&
    !(
      command === "kubernetes" &&
      (options.only === "external-secret" || options.only === "gitops")
    )
  ) {
    throw new Error(
      "--secret-store, --secret-store-kind, and --remote-key-prefix can only be used with kubernetes --only external-secret or gitops",
    );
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
      if (options.disk && options.all) {
        if (parsedArgs.length !== 0) {
          throw new Error(
            "diff --all --disk takes no environment name arguments",
          );
        }
      } else if (options.disk) {
        if (parsedArgs.length !== 1) {
          throw new Error(
            "diff --disk command requires exactly one argument: the environment name",
          );
        }
      } else if (parsedArgs.length !== 2) {
        throw new Error(
          "diff command requires exactly two arguments: the environment names",
        );
      }
      return {
        name: "diff",
        description: options.all
          ? "Compare all environments against files on disk"
          : options.disk
            ? "Compare rendered environment against files on disk"
            : "Compare two environments with secrets redacted",
        options,
        args: parsedArgs,
      };
    case "explain":
      if (parsedArgs.length !== 2) {
        throw new Error(
          "explain command requires an environment name and key: explain <env-name> <key>",
        );
      }
      return {
        name: "explain",
        description: "Trace a variable or schema path across projects",
        options,
        args: parsedArgs,
      };
    case "docs":
      if (parsedArgs.length !== 1) {
        throw new Error(
          "docs command requires exactly one argument: the environment name",
        );
      }
      return {
        name: "docs",
        description: "Print environment variable documentation",
        options,
        args: parsedArgs,
      };
    case "secrets":
      if (parsedArgs.length !== 1) {
        throw new Error(
          "secrets command requires exactly one argument: the environment name",
        );
      }
      return {
        name: "secrets",
        description: "List or verify required secret environment variables",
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
      if (parsedArgs.length > 1) {
        throw new Error("init command accepts at most one argument: [dir]");
      }
      return {
        name: "init",
        description: "Initialize example environment files",
        options,
        args: parsedArgs,
      };
    case "import":
      if (parsedArgs.length === 0) {
        throw new Error(
          "import command requires at least one input file: import <file | name=file>...",
        );
      }
      return {
        name: "import",
        description: "Import existing .env files into genenvs modules",
        options,
        args: parsedArgs,
      };
    case "help":
      if (parsedArgs.length > 1) {
        throw new Error(
          "help command accepts at most one argument: help [command]",
        );
      }
      return {
        name: "help",
        description: "Show help",
        options,
        args: parsedArgs,
      };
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

const AUTO_DISCOVER_CWD_COMMANDS = new Set([
  "generate",
  "check",
  "diff",
  "explain",
  "docs",
  "secrets",
  "manifest",
  "kubernetes",
  "exec",
  "list",
]);

async function hasEnvModules(dir: string): Promise<boolean> {
  try {
    const entries = await readdir(dir);
    return entries.some((entry) => entry.endsWith(".env.ts"));
  } catch {
    return false;
  }
}

async function resolveAutoDiscoveredCwd(
  callerCwd: string,
): Promise<string | null> {
  if (await hasEnvModules(callerCwd)) {
    return null;
  }
  const envsDir = path.join(callerCwd, "envs");
  return (await hasEnvModules(envsDir)) ? envsDir : null;
}

export async function runCli() {
  try {
    const args = process.argv.slice(2);
    if (args.length === 0) {
      printHelp();
      process.exit(1);
    }

    const command = parseCliArgs(args);
    const callerCwd = process.cwd();
    let autoDiscoveredCwd = false;
    if (
      !command.options.cwdExplicit &&
      AUTO_DISCOVER_CWD_COMMANDS.has(command.name)
    ) {
      const discoveredDir = await resolveAutoDiscoveredCwd(callerCwd);
      if (discoveredDir) {
        autoDiscoveredCwd = true;
        command.options.cwd = discoveredDir;
      }
    }
    const moduleCwd =
      command.options.cwd !== callerCwd
        ? path.resolve(callerCwd, command.options.cwd)
        : callerCwd;
    const rebaseBaseDir = autoDiscoveredCwd ? callerCwd : moduleCwd;

    // Validate and change directory if --cwd is specified (import resolves/creates cwd itself)
    if (command.name !== "import" && command.options.cwd !== callerCwd) {
      const targetDir = await validateDirectory(command.options.cwd);
      process.chdir(targetDir);
      command.options.cwd = targetDir;
      if (
        command.name !== "diff" &&
        command.name !== "explain" &&
        command.name !== "docs" &&
        command.name !== "secrets" &&
        command.name !== "manifest" &&
        command.name !== "kubernetes" &&
        command.name !== "exec"
      ) {
        console.log(`Changed working directory to: ${targetDir}`);
      }
    }

    if (!command.options.watch) {
      if (command.options.secretsJson !== undefined) {
        setSecretOverrides(
          await loadSecretsInput(
            "json",
            command.options.secretsJson,
            callerCwd,
            moduleCwd,
          ),
        );
      } else if (command.options.secretsYaml !== undefined) {
        setSecretOverrides(
          await loadSecretsInput(
            "yaml",
            command.options.secretsYaml,
            callerCwd,
            moduleCwd,
          ),
        );
      } else if (command.options.secretsEnv !== undefined) {
        setSecretOverrides(
          await loadSecretsInput(
            "env",
            command.options.secretsEnv,
            callerCwd,
            moduleCwd,
          ),
        );
      }
    }

    // Validate rebase directory if specified
    if (
      (command.name === "generate" ||
        (command.name === "diff" && command.options.disk)) &&
      command.options.rebase
    ) {
      // get absolute path
      const rebaseDir = path.resolve(rebaseBaseDir, command.options.rebase);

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
      if (command.name === "generate") {
        console.log(`Output directory set to: ${envDir}`);
      }
    }

    switch (command.name) {
      case "help":
        printHelp(command.args[0]);
        break;
      case "version":
        console.log(VERSION);
        break;
      case "generate":
        if (command.options.watch) {
          process.exitCode = await watchAndGenerate(
            args,
            process.cwd(),
            callerCwd,
            rebaseBaseDir,
          );
        } else {
          const baseDir = command.options.rebase ?? process.cwd();
          await generateEnvByName({
            dryRun: command.options.dryRun,
            envName: command.args[0],
            outputRoot: baseDir,
            noEnvComments: command.options.noEnvComments,
            projects: command.options.projects,
            flat: command.options.flat,
            allowPlaintextSecrets: command.options.allowPlaintextSecrets,
          });
        }
        break;
      case "check":
        await checkEnvironments(process.cwd(), command.options.projects);
        break;
      case "diff":
        if (
          command.options.disk && command.options.all
            ? await diffAllEnvironmentsAgainstDisk(
                process.cwd(),
                command.options.rebase ?? process.cwd(),
                command.options.projects,
                command.options.noEnvComments,
                command.options.flat,
              )
            : command.options.disk
              ? await diffEnvironmentAgainstDisk(
                  command.args[0],
                  process.cwd(),
                  command.options.rebase ?? process.cwd(),
                  command.options.projects,
                  command.options.noEnvComments,
                  command.options.flat,
                )
              : await diffEnvironments(
                  command.args[0],
                  command.args[1],
                  process.cwd(),
                  command.options.projects,
                )
        ) {
          process.exitCode = 1;
        }
        break;
      case "explain":
        await explainEnvironmentKey(
          command.args[0],
          command.args[1],
          process.cwd(),
          command.options.projects,
        );
        break;
      case "docs":
        await printEnvironmentDocs(
          command.args[0],
          process.cwd(),
          command.options.projects,
          command.options.format,
        );
        break;
      case "secrets":
        await printEnvironmentSecrets(
          command.args[0],
          process.cwd(),
          command.options.projects,
          command.options.verify,
        );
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
          command.options.secretStore,
          command.options.secretStoreKind,
          command.options.remoteKeyPrefix,
        );
        break;
      case "exec":
        process.exitCode = await executeWithEnvironment(
          command.args[0],
          command.args.slice(2),
          process.cwd(),
          command.options.projects,
          command.options.allowPlaintextSecrets,
          callerCwd,
        );
        break;
      case "list":
        await printProjects(process.cwd());
        break;
      case "init":
        await runInit(
          command.options.cwd,
          command.options.dryRun,
          command.args[0],
        );
        break;
      case "import":
        await runImport({
          inputs: command.args,
          cwd: moduleCwd,
          inputBaseDir: callerCwd,
          dryRun: command.options.dryRun,
          project: command.options.projects?.[0],
          extractSecretsYaml: command.options.extractSecretsYaml,
        });
        break;
    }
  } catch (error) {
    console.error(
      "Error:",
      error instanceof Error ? error.message : String(error),
    );
    process.exit(1);
  } finally {
    setSecretOverrides(null);
  }
}
