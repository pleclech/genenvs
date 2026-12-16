import { watch } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Glob } from "bun";
import { printDiffContent, printUnifiedHunkDiff } from "./diff";
import { escapeCommentControlCharacters, quoteEnvString } from "./env";
import {
  isLikelySecret,
  parseDotEnv,
  runImport,
  unescapeDoubleQuoted,
} from "./import";
import { runInit } from "./init";
import {
  assertNoSymlinkedAncestors,
  generateEnv,
  renderEnv,
  validateDestinationPath,
} from "./render";
import {
  getSchemaDescriptions,
  getSchemaIndexSecretRules,
  getValueFromPath,
  resolveSchemaSecretMetadata,
  type SchemaIndexSecretRule,
} from "./schema";
import {
  getMissingSecretEnvName,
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

class SafeCliError extends Error {}

function validateEnvironmentName(envName: string): void {
  if (
    envName.length === 0 ||
    envName === "." ||
    envName === ".." ||
    envName.includes("/") ||
    envName.includes("\\") ||
    envName.includes("\0")
  ) {
    throw new SafeCliError(`invalid environment name: ${envName}`);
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
    try {
      await stat(modPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new SafeCliError(
          `${envName}: environment file not found (${modName})`,
        );
      }
      throw error;
    }

    const mod = await import(modPath);
    const importedConfig = mod.config as ExportEnv<ExportEnvSchema> | undefined;
    if (!importedConfig) {
      throw new SafeCliError(
        `${envName}: module must export 'config' (add 'export const config = makeConfig(...)')`,
      );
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
  /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?(\.[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?)*$/;
const VALUE_OPTIONS = new Set([
  "--cwd",
  "--project",
  "--out-dir",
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
  outDir?: string;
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
  } catch (error) {
    if (error instanceof SafeCliError) {
      throw error;
    }
    throw new Error(
      `${envName}: environment module could not be loaded (run 'bun ${envName}.env.ts' in your env directory to inspect the full error)`,
    );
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

function findClosingQuoteIndexInSegment(
  segment: string,
  quoteChar: string,
): number {
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quoteChar === '"' && ch === "\\") {
      i++;
      continue;
    }
    if (ch === quoteChar) return i;
  }
  return -1;
}

function hasClosingQuote(segment: string, quoteChar: string): boolean {
  return findClosingQuoteIndexInSegment(segment, quoteChar) !== -1;
}

function extractUnquotedEnvValue(rhs: string): string {
  const trimmed = rhs.trimStart();
  if (
    trimmed.startsWith('"') ||
    trimmed.startsWith("'") ||
    trimmed.startsWith("`")
  ) {
    const q = trimmed[0];
    const closeIdx = findClosingQuoteIndexInSegment(trimmed.slice(1), q);
    const raw =
      closeIdx !== -1
        ? trimmed.slice(1, 1 + closeIdx)
        : trimmed.slice(1).trimEnd();
    return q === '"' ? unescapeDoubleQuoted(raw) : raw;
  }

  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "#" && (i === 0 || /\s/.test(trimmed[i - 1]))) {
      return trimmed.slice(0, i).trimEnd();
    }
  }
  return trimmed.trimEnd();
}

function normalizeDiskKeyForSecretCheck(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9_]+/g, "_");
}

function redactEnvDiskSecrets(
  content: string,
  secretVarNames: ReadonlySet<string>,
  knownPublicVarNames: ReadonlySet<string> = new Set(),
): string {
  const hasBom = content.startsWith("\uFEFF");
  const normalized = hasBom ? content.slice(1) : content;
  const lines = normalized.match(/[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+$/g) ?? [];
  const output: string[] = [];
  let multilineQuote: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const lineEnding = rawLine.endsWith("\r\n")
      ? "\r\n"
      : rawLine.endsWith("\n")
        ? "\n"
        : rawLine.endsWith("\r")
          ? "\r"
          : "";
    const lineBody = rawLine.slice(0, rawLine.length - lineEnding.length);
    const bomPrefix = i === 0 && hasBom ? "\uFEFF" : "";

    if (multilineQuote !== null) {
      if (hasClosingQuote(lineBody, multilineQuote)) {
        multilineQuote = null;
      }
      continue;
    }

    const match = lineBody.match(
      /^([ \t]*(?:export[ \t]+)?)("[^"\r\n]+"|'[^'\r\n]+'|[^\s=#][^=\r\n]*?)[ \t]*=(.*)$/,
    );
    if (match) {
      const prefix = match[1];
      const rawName = match[2];
      const name =
        (rawName.startsWith('"') && rawName.endsWith('"')) ||
        (rawName.startsWith("'") && rawName.endsWith("'"))
          ? rawName.slice(1, -1)
          : rawName.trimEnd();
      const rhs = match[3].trimStart();
      const normalizedName = normalizeDiskKeyForSecretCheck(name);
      const unquotedRhs = extractUnquotedEnvValue(rhs);
      const isKnownPublic = knownPublicVarNames.has(name);
      const keyForSecretCheck = isKnownPublic ? "" : normalizedName;
      const shouldRedact =
        secretVarNames.has(name) ||
        isLikelySecret(keyForSecretCheck, unquotedRhs ? [unquotedRhs] : []);

      if (
        !shouldRedact &&
        (rhs.startsWith('"') || rhs.startsWith("'") || rhs.startsWith("`"))
      ) {
        const quoteChar = rhs[0];
        if (!hasClosingQuote(rhs.slice(1), quoteChar)) {
          const collected = [rhs.slice(1)];
          let endIndex = lines.length - 1;
          for (let j = i + 1; j < lines.length; j++) {
            const lookLine = lines[j].replace(/(?:\r\n|\n|\r)$/, "");
            const closeIdx = findClosingQuoteIndexInSegment(
              lookLine,
              quoteChar,
            );
            if (closeIdx !== -1) {
              collected.push(lookLine.slice(0, closeIdx));
              endIndex = j;
              break;
            }
            collected.push(lookLine);
          }
          const fullRaw = collected.join("\n");
          const unescapedBody =
            quoteChar === '"' ? unescapeDoubleQuoted(fullRaw) : fullRaw;
          const candidates = [
            unescapedBody,
            ...unescapedBody.split(/\r?\n/),
          ].filter((part) => part.length > 0);
          if (isLikelySecret(keyForSecretCheck, candidates)) {
            output.push(
              `${bomPrefix}${prefix}${rawName}="[REDACTED]"${lineEnding}`,
            );
            i = endIndex;
            continue;
          }
        }
      }

      if (shouldRedact) {
        output.push(
          `${bomPrefix}${prefix}${rawName}="[REDACTED]"${lineEnding}`,
        );
        if (rhs.startsWith('"') || rhs.startsWith("'") || rhs.startsWith("`")) {
          const quoteChar = rhs[0];
          if (!hasClosingQuote(rhs.slice(1), quoteChar)) {
            multilineQuote = quoteChar;
          }
        }
        continue;
      }
    }

    const commentKvMatch = lineBody.match(
      /^([ \t]*#+[ \t]*(?:export[ \t]+)?)("[^"\r\n]+"|'[^'\r\n]+'|[^\s=#][^=\r\n]*?)[ \t]*=(.*)$/,
    );
    if (commentKvMatch) {
      const commentPrefix = commentKvMatch[1];
      const rawName = commentKvMatch[2];
      const name =
        (rawName.startsWith('"') && rawName.endsWith('"')) ||
        (rawName.startsWith("'") && rawName.endsWith("'"))
          ? rawName.slice(1, -1)
          : rawName.trimEnd();
      const rhs = commentKvMatch[3].trimStart();
      const keyForSecretCheck = knownPublicVarNames.has(name)
        ? ""
        : normalizeDiskKeyForSecretCheck(name);
      const unquotedRhs = extractUnquotedEnvValue(rhs);
      if (
        secretVarNames.has(name) ||
        isLikelySecret(keyForSecretCheck, unquotedRhs ? [unquotedRhs] : [])
      ) {
        output.push(
          `${bomPrefix}${commentPrefix}${rawName}="[REDACTED]"${lineEnding}`,
        );
        if (rhs.startsWith('"') || rhs.startsWith("'") || rhs.startsWith("`")) {
          const quoteChar = rhs[0];
          if (!hasClosingQuote(rhs.slice(1), quoteChar)) {
            multilineQuote = quoteChar;
          }
        }
        continue;
      }
    }

    const nonCommentTrimmed = lineBody.replace(/^[ \t]*#+[ \t]*/, "").trim();
    if (
      nonCommentTrimmed &&
      isLikelySecret("", [
        nonCommentTrimmed,
        unescapeDoubleQuoted(nonCommentTrimmed),
      ])
    ) {
      const commentLeader = lineBody.match(/^[ \t]*#+[ \t]*/)?.[0] ?? "";
      output.push(`${bomPrefix}${commentLeader}[REDACTED]${lineEnding}`);
      continue;
    }

    output.push(`${bomPrefix}${rawLine}`);
  }

  return output.join("");
}

function hasLikelyPlaintextSecretsInDiskFile(
  rawDiskContent: string,
  renderedContent: string,
): boolean {
  const normalizedDisk = stripGeneratedTimestampHeader(rawDiskContent);
  const normalizedRendered = stripGeneratedTimestampHeader(renderedContent);
  const renderedLines = new Set(
    normalizedRendered.split(/\r?\n/).map((line) => line.trim()),
  );
  const keyValuePairPattern =
    /(?:^|[{[,;\s])(?:-\s+)?(?:\[\s*)?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([A-Za-z0-9_.-]+))(?:\s*\])?[ \t]*[:=][ \t]*(\[REDACTED\]|<REDACTED>|"""|'''|"(?:\\.|[^"])*(?:"|$)|'(?:\\.|[^'])*(?:'|$)|`(?:\\.|[^`])*(?:`|$)|[^,}\]{[\s"'`;#]*(?:[ \t]+[^,}\]{[\s"'`;#]+)*)/g;

  const redactedTokens = new Set([
    "",
    "[REDACTED]",
    "<REDACTED>",
    "REDACTED",
    "null",
    "undefined",
    "{",
    "[",
    "}",
    "]",
  ]);

  const unquoteDiskLiteral = (rawVal: string): string => {
    if (rawVal === '""' || rawVal === "''" || rawVal === "``") return "";
    if (
      (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2) ||
      (rawVal.startsWith("`") && rawVal.endsWith("`") && rawVal.length >= 2)
    ) {
      return rawVal.slice(1, -1);
    }
    if (
      rawVal.startsWith('"') ||
      rawVal.startsWith("'") ||
      rawVal.startsWith("`")
    ) {
      return rawVal.length > 1 ? rawVal.slice(1) : rawVal;
    }
    return rawVal;
  };

  const containsSecretValue = (text: string): boolean => {
    const trimmedText = text.trim();
    if (!trimmedText) return false;
    if (
      !redactedTokens.has(trimmedText) &&
      isLikelySecret("", [trimmedText, unescapeDoubleQuoted(trimmedText)])
    ) {
      return true;
    }
    const strippedPrefix = trimmedText
      .replace(/^(?:#|\/\/|\*+|-\s+)+/, "")
      .trim();
    if (
      strippedPrefix &&
      !redactedTokens.has(strippedPrefix) &&
      isLikelySecret("", [strippedPrefix, unescapeDoubleQuoted(strippedPrefix)])
    ) {
      return true;
    }
    for (const litMatch of text.matchAll(
      /"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|`((?:\\.|[^`])*)`/g,
    )) {
      const inner = litMatch[1] ?? litMatch[2] ?? litMatch[3] ?? "";
      if (
        inner &&
        !redactedTokens.has(inner) &&
        isLikelySecret("", [inner, unescapeDoubleQuoted(inner)])
      ) {
        return true;
      }
    }
    for (const token of trimmedText.split(/[\s,[\]{}();"']+/).filter(Boolean)) {
      const cleaned = token.replace(/^[-`#/*]+|[`*/]+$/g, "");
      if (
        cleaned &&
        !redactedTokens.has(cleaned) &&
        isLikelySecret("", [cleaned, unescapeDoubleQuoted(cleaned)])
      ) {
        return true;
      }
    }
    return false;
  };

  const lineHasSecretPair = (rawLine: string): boolean => {
    const trimmed = rawLine.trim();
    if (!trimmed) return false;

    const tomlHeaderMatch = trimmed.match(
      /^\[\[?[ \t]*(.+?)[ \t]*\]\]?(?:[ \t]*#.*)?$/,
    );
    if (tomlHeaderMatch) {
      for (const segMatch of tomlHeaderMatch[1].matchAll(
        /"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([^.\s]+)/g,
      )) {
        const seg = (segMatch[1] ?? segMatch[2] ?? segMatch[3] ?? "").trim();
        const normalizedSeg = normalizeDiskKeyForSecretCheck(seg);
        if (normalizedSeg && isLikelySecret(normalizedSeg, [])) {
          return true;
        }
      }
    }

    const yamlSpacedMatch = rawLine.match(
      /^[ \t]*(?:-[ \t]+)*([^"'{[\s/][^:\r\n]*?)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/,
    );
    if (yamlSpacedMatch) {
      const yamlKey = yamlSpacedMatch[1].trim();
      const rawYamlVal = (yamlSpacedMatch[2] ?? "").trim();
      const unquotedYamlVal = unquoteDiskLiteral(rawYamlVal);
      if (
        !(
          rawYamlVal !== "" &&
          (rawYamlVal === '""' ||
            rawYamlVal === "''" ||
            rawYamlVal === "``" ||
            redactedTokens.has(unquotedYamlVal))
        )
      ) {
        const normalizedYamlKey = normalizeDiskKeyForSecretCheck(yamlKey);
        if (
          (unquotedYamlVal && isLikelySecret("", [unquotedYamlVal])) ||
          isLikelySecret(
            normalizedYamlKey,
            unquotedYamlVal ? [unquotedYamlVal] : [],
          )
        ) {
          return true;
        }
      }
    }

    for (const kvMatch of rawLine.matchAll(keyValuePairPattern)) {
      const key = kvMatch[1] ?? kvMatch[2] ?? kvMatch[3] ?? "";
      const rawVal = (kvMatch[4] ?? "")
        .trim()
        .replace(/[,;]+$/, "")
        .trim();
      const unquotedVal = unquoteDiskLiteral(rawVal);
      if (
        rawVal !== "" &&
        (rawVal === '""' ||
          rawVal === "''" ||
          rawVal === "``" ||
          redactedTokens.has(unquotedVal))
      ) {
        continue;
      }
      const normalizedKey = normalizeDiskKeyForSecretCheck(key);
      if (
        (unquotedVal &&
          isLikelySecret("", [
            unquotedVal,
            unescapeDoubleQuoted(unquotedVal),
          ])) ||
        isLikelySecret(normalizedKey, unquotedVal ? [unquotedVal] : [])
      ) {
        return true;
      }
    }

    const tomlDottedMatch = rawLine.match(
      /^[ \t]*((?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[A-Za-z0-9_-]+)(?:[ \t]*\.[ \t]*(?:"(?:\\.|[^"])*"|'(?:\\.|[^'])*'|[A-Za-z0-9_-]+))+)[ \t]*=[ \t]*(.*)$/,
    );
    if (tomlDottedMatch) {
      const rawKeyPath = tomlDottedMatch[1];
      const rawTomlVal = tomlDottedMatch[2]
        .trim()
        .replace(/[,;]+$/, "")
        .trim();
      const unquotedTomlVal = unquoteDiskLiteral(rawTomlVal);
      if (
        !(
          rawTomlVal !== "" &&
          (rawTomlVal === '""' ||
            rawTomlVal === "''" ||
            rawTomlVal === "``" ||
            redactedTokens.has(unquotedTomlVal))
        )
      ) {
        if (
          unquotedTomlVal &&
          isLikelySecret("", [
            unquotedTomlVal,
            unescapeDoubleQuoted(unquotedTomlVal),
          ])
        ) {
          return true;
        }
        for (const segMatch of rawKeyPath.matchAll(
          /"((?:\\.|[^"])*)"|'((?:\\.|[^'])*)'|([A-Za-z0-9_-]+)/g,
        )) {
          const seg = (segMatch[1] ?? segMatch[2] ?? segMatch[3] ?? "").trim();
          const normalizedSeg = normalizeDiskKeyForSecretCheck(seg);
          if (
            normalizedSeg &&
            isLikelySecret(
              normalizedSeg,
              unquotedTomlVal ? [unquotedTomlVal] : [],
            )
          ) {
            return true;
          }
        }
      }
    }

    return false;
  };

  for (const rawInputLine of normalizedDisk.split(/\r?\n/)) {
    if (renderedLines.has(rawInputLine.trim())) {
      continue;
    }
    if (containsSecretValue(rawInputLine)) {
      return true;
    }
    if (lineHasSecretPair(rawInputLine)) {
      return true;
    }
    const strippedLine = rawInputLine
      .replace(/\/\*.*?\*\//g, "")
      .replace(/^[^"'`]*?\*\//, "")
      .replace(/^[ \t]*(?:#|\/\/|\*+)+[ \t]*/, "");
    if (
      strippedLine &&
      strippedLine !== rawInputLine &&
      lineHasSecretPair(strippedLine)
    ) {
      return true;
    }
  }

  return false;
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

    if (rawDiskContent !== undefined) {
      if (artifact.format === "env") {
        const secretVarNames = new Set(
          (artifact.variables ?? [])
            .filter((variable) => variable.secret)
            .map((variable) => variable.name),
        );
        const knownPublicVarNames = new Set(
          (artifact.variables ?? [])
            .filter((variable) => !variable.secret)
            .map((variable) => variable.name),
        );
        rawDiskContent = redactEnvDiskSecrets(
          rawDiskContent,
          secretVarNames,
          knownPublicVarNames,
        );
      } else if (artifact.hasSecrets) {
        throw new Error(
          `${envName}: cannot diff secret-bearing ${artifact.format} file <${artifact.relPath}> against disk without risking secret exposure`,
        );
      } else if (
        hasLikelyPlaintextSecretsInDiskFile(rawDiskContent, artifact.content)
      ) {
        throw new Error(
          `${envName}: cannot diff ${artifact.format} file <${artifact.relPath}> against disk because disk content contains potential stale or unredacted secrets`,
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
): { found: boolean; value: unknown; schemaPath: string } {
  if (!dotPath) return { found: false, value: undefined, schemaPath: "" };
  const segments = dotPath.split(".");
  const schemaSegments: string[] = [];
  let current: unknown = root;
  for (const segment of segments) {
    if (
      ["__proto__", "constructor", "prototype", "$schema"].includes(segment) ||
      current === null ||
      typeof current !== "object" ||
      !Object.hasOwn(current, segment)
    ) {
      return { found: false, value: undefined, schemaPath: "" };
    }
    if (!(Array.isArray(current) && /^\d+$/.test(segment))) {
      schemaSegments.push(segment);
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return {
    found: true,
    value: current,
    schemaPath: schemaSegments.join("."),
  };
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

  const { descriptions } = resolveSchemaSecretMetadata(
    loaded.config.env.$schema,
    loaded.config.env,
  );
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

  const dotLookup = readDotPathValue(loaded.config.env, cleanQuery);
  const normalizedQuery =
    dotLookup.found && dotLookup.schemaPath ? dotLookup.schemaPath : cleanQuery;
  const schemaMeta = Object.hasOwn(descriptions, normalizedQuery)
    ? descriptions[normalizedQuery]
    : undefined;

  let isSecretPath = Boolean(schemaMeta?.secret);
  let inheritedSourceEnv = schemaMeta?.sourceEnv;
  if (!isSecretPath && normalizedQuery) {
    const parts = normalizedQuery.split(".");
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
    normalizedQuery.length > 0 &&
    Object.entries(descriptions).some(
      ([descPath, meta]) =>
        meta.secret &&
        (descPath === normalizedQuery ||
          descPath.startsWith(`${normalizedQuery}.`)),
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
          cleanKey.startsWith(`${cleanQuery}.`) ||
          normalizedQuery === cleanKey ||
          normalizedQuery.startsWith(`${cleanKey}.`) ||
          cleanKey.startsWith(`${normalizedQuery}.`)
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

type JsonSchemaDefInfo = {
  paths: Set<string>;
  inSecret: boolean;
  relSecretSubpaths: Set<string>;
  indexDepths: Set<number>;
};

function collectJsonSchemaDefRefs(
  rawSchema: Record<string, unknown>,
  descriptions: Readonly<
    Record<string, { description: string; secret: boolean; sourceEnv?: string }>
  >,
  indexSecretRules: readonly SchemaIndexSecretRule[],
): Map<string, JsonSchemaDefInfo> {
  const defInfos = new Map<string, JsonSchemaDefInfo>();
  const defsSources: Array<Record<string, unknown>> = [];
  if (
    rawSchema.$defs &&
    typeof rawSchema.$defs === "object" &&
    !Array.isArray(rawSchema.$defs)
  ) {
    defsSources.push(rawSchema.$defs as Record<string, unknown>);
  }
  if (
    rawSchema.definitions &&
    typeof rawSchema.definitions === "object" &&
    !Array.isArray(rawSchema.definitions)
  ) {
    defsSources.push(rawSchema.definitions as Record<string, unknown>);
  }

  // Bound explored $defs paths to prefixes that can match known descriptions or index rules
  // so cyclic ArkType $ref schemas converge instead of expanding paths infinitely.
  const relevantPrefixes = new Set<string>([""]);
  const addPrefixes = (dotPath: string): void => {
    if (!dotPath) return;
    const parts = dotPath.split(".");
    for (let i = 1; i <= parts.length; i++) {
      relevantPrefixes.add(parts.slice(0, i).join("."));
    }
  };
  for (const key of Object.keys(descriptions)) {
    addPrefixes(key);
  }
  const maxDepthByPath = new Map<string, number>();
  for (const rule of indexSecretRules) {
    addPrefixes(rule.parentPath);
    const depth = rule.indexNesting ?? 0;
    const prev = maxDepthByPath.get(rule.parentPath) ?? -1;
    if (depth > prev) maxDepthByPath.set(rule.parentPath, depth);
  }

  const visited = new Set<string>();
  let changed = false;

  const isPathSecret = (p: string): boolean => {
    if (!p) return false;
    if (Object.hasOwn(descriptions, p) && descriptions[p].secret) return true;
    const parts = p.split(".");
    for (let i = parts.length - 1; i >= 1; i--) {
      const parent = parts.slice(0, i).join(".");
      if (Object.hasOwn(descriptions, parent) && descriptions[parent].secret) {
        return true;
      }
    }
    return false;
  };

  const visit = (
    node: unknown,
    currentPath: string,
    inSecret: boolean,
    relSecretSubpaths: readonly string[] = [],
    localIndexDepth = 0,
    seen = new WeakSet<object>(),
  ): void => {
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(
          item,
          currentPath,
          inSecret,
          relSecretSubpaths,
          localIndexDepth,
          seen,
        );
      }
      return;
    }
    const record = node as Record<string, unknown>;
    const nodeInSecret =
      inSecret || isPathSecret(currentPath) || relSecretSubpaths.includes("");

    if (typeof record.$ref === "string") {
      const refMatch = record.$ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/);
      if (refMatch) {
        const defKey = refMatch[1];
        let info = defInfos.get(defKey);
        if (!info) {
          info = {
            paths: new Set(),
            inSecret: false,
            relSecretSubpaths: new Set(),
            indexDepths: new Set(),
          };
          defInfos.set(defKey, info);
          changed = true;
        }
        if (
          currentPath &&
          relevantPrefixes.has(currentPath) &&
          !info.paths.has(currentPath)
        ) {
          info.paths.add(currentPath);
          changed = true;
        }
        const maxAllowedDepth = maxDepthByPath.get(currentPath) ?? 0;
        if (
          localIndexDepth <= maxAllowedDepth &&
          !info.indexDepths.has(localIndexDepth)
        ) {
          info.indexDepths.add(localIndexDepth);
          changed = true;
        }
        if (nodeInSecret && !info.inSecret) {
          info.inSecret = true;
          changed = true;
        }
        for (const sub of relSecretSubpaths) {
          if (sub !== "" && !info.relSecretSubpaths.has(sub)) {
            info.relSecretSubpaths.add(sub);
            changed = true;
          }
        }
      }
    }

    if (
      record.properties &&
      typeof record.properties === "object" &&
      !Array.isArray(record.properties)
    ) {
      for (const [propKey, propSchema] of Object.entries(
        record.properties as Record<string, unknown>,
      )) {
        const nextPath = currentPath ? `${currentPath}.${propKey}` : propKey;
        const nextRelSubpaths = relSecretSubpaths
          .filter((sub) => sub === propKey || sub.startsWith(`${propKey}.`))
          .map((sub) => (sub === propKey ? "" : sub.slice(propKey.length + 1)));
        visit(propSchema, nextPath, nodeInSecret, nextRelSubpaths, 0, seen);
      }
    }
    if (
      record.patternProperties &&
      typeof record.patternProperties === "object" &&
      !Array.isArray(record.patternProperties)
    ) {
      for (const [subKey, subSchema] of Object.entries(
        record.patternProperties as Record<string, unknown>,
      )) {
        const matchingRules = indexSecretRules.filter(
          (rule) =>
            rule.parentPath === currentPath &&
            rule.secret &&
            (rule.indexNesting ?? 0) === localIndexDepth &&
            (rule.rawPattern === subKey ||
              (rule.rawPattern === undefined && subKey === "")),
        );
        const patternIsSecret =
          nodeInSecret ||
          matchingRules.some((rule) => rule.nestedSecretSubpaths.length === 0);
        const nextRelSubpaths = Array.from(
          new Set([
            ...relSecretSubpaths,
            ...matchingRules.flatMap((rule) => rule.nestedSecretSubpaths),
          ]),
        );
        visit(
          subSchema,
          currentPath,
          patternIsSecret,
          nextRelSubpaths,
          localIndexDepth + 1,
          seen,
        );
      }
    }
    for (const [key, value] of Object.entries(record)) {
      if (
        key === "properties" ||
        key === "patternProperties" ||
        key === "$defs" ||
        key === "definitions"
      ) {
        continue;
      }
      const matchingAdditionalRules =
        key === "additionalProperties"
          ? indexSecretRules.filter(
              (rule) =>
                rule.parentPath === currentPath &&
                rule.secret &&
                (rule.indexNesting ?? 0) === localIndexDepth &&
                rule.rawPattern === undefined,
            )
          : [];
      const subSecret =
        nodeInSecret ||
        matchingAdditionalRules.some(
          (rule) => rule.nestedSecretSubpaths.length === 0,
        );
      const nextRelSubpaths =
        key === "additionalProperties"
          ? Array.from(
              new Set([
                ...relSecretSubpaths,
                ...matchingAdditionalRules.flatMap(
                  (rule) => rule.nestedSecretSubpaths,
                ),
              ]),
            )
          : relSecretSubpaths;
      const nextIndexDepth =
        key === "additionalProperties" ? localIndexDepth + 1 : localIndexDepth;
      visit(
        value,
        currentPath,
        subSecret,
        nextRelSubpaths,
        nextIndexDepth,
        seen,
      );
    }
  };

  visit(rawSchema, "", false);
  do {
    changed = false;
    for (const defsObj of defsSources) {
      for (const [defKey, defSchema] of Object.entries(defsObj)) {
        const info = defInfos.get(defKey);
        if (!info) continue;
        const pathsToVisit =
          info.paths.size > 0 ? Array.from(info.paths) : [""];
        const depthsToVisit =
          info.indexDepths.size > 0
            ? Array.from(info.indexDepths).sort((a, b) => a - b)
            : [0];
        const relList = Array.from(info.relSecretSubpaths).sort();
        const relKey = relList.join("\0");
        for (const p of pathsToVisit) {
          for (const depth of depthsToVisit) {
            const visitKey = `${defKey}\0${p}\0${depth}\0${info.inSecret ? "1" : "0"}\0${relKey}`;
            if (visited.has(visitKey)) continue;
            visited.add(visitKey);
            visit(defSchema, p, info.inSecret, relList, depth);
          }
        }
      }
    }
  } while (changed);

  return defInfos;
}

function collectDirectDefRefs(
  node: unknown,
  out = new Set<string>(),
  seen = new WeakSet<object>(),
): Set<string> {
  if (!node || typeof node !== "object") return out;
  if (seen.has(node)) return out;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectDirectDefRefs(item, out, seen);
    return out;
  }
  const record = node as Record<string, unknown>;
  if (typeof record.$ref === "string") {
    const match = record.$ref.match(/^#\/(?:\$defs|definitions)\/(.+)$/);
    if (match) out.add(match[1]);
  }
  for (const [key, value] of Object.entries(record)) {
    if (key === "$defs" || key === "definitions") continue;
    collectDirectDefRefs(value, out, seen);
  }
  return out;
}

function computeSecretDefKeys(
  rawSchema: Record<string, unknown>,
  defInfos: ReadonlyMap<string, JsonSchemaDefInfo>,
  descriptions: Readonly<
    Record<string, { description: string; secret: boolean; sourceEnv?: string }>
  >,
  indexSecretRules: readonly SchemaIndexSecretRule[],
): Set<string> {
  const secretDefs = new Set<string>();
  const defNodes = new Map<string, unknown[]>();
  for (const containerKey of ["$defs", "definitions"] as const) {
    const container = rawSchema[containerKey];
    if (
      container &&
      typeof container === "object" &&
      !Array.isArray(container)
    ) {
      for (const [defKey, defSchema] of Object.entries(
        container as Record<string, unknown>,
      )) {
        const list = defNodes.get(defKey) ?? [];
        list.push(defSchema);
        defNodes.set(defKey, list);
      }
    }
  }

  const descEntries = Object.entries(descriptions).filter(
    ([, meta]) => meta.secret,
  );

  for (const defKey of defNodes.keys()) {
    const info = defInfos.get(defKey);
    if (info?.inSecret || (info && info.relSecretSubpaths.size > 0)) {
      secretDefs.add(defKey);
      continue;
    }
    const candidatePaths =
      info && info.paths.size > 0 ? Array.from(info.paths) : [""];
    const hasDescendantSecret = candidatePaths.some(
      (cp) =>
        descEntries.some(
          ([descPath]) =>
            cp === "" || descPath === cp || descPath.startsWith(`${cp}.`),
        ) ||
        indexSecretRules.some(
          (rule) =>
            rule.secret &&
            (cp === "" ||
              rule.parentPath === cp ||
              rule.parentPath.startsWith(`${cp}.`)),
        ),
    );
    if (hasDescendantSecret) {
      secretDefs.add(defKey);
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [defKey, schemas] of defNodes.entries()) {
      if (secretDefs.has(defKey)) continue;
      for (const defSchema of schemas) {
        const refs = collectDirectDefRefs(defSchema);
        if (Array.from(refs).some((target) => secretDefs.has(target))) {
          secretDefs.add(defKey);
          changed = true;
          break;
        }
      }
    }
  }

  return secretDefs;
}

function sanitizeJsonSchemaNode(
  node: unknown,
  descriptions: Readonly<
    Record<string, { description: string; secret: boolean; sourceEnv?: string }>
  >,
  currentPaths: readonly string[],
  inSecret: boolean,
  defInfos: ReadonlyMap<string, JsonSchemaDefInfo> = new Map(),
  indexSecretRules: readonly SchemaIndexSecretRule[] = [],
  relSecretSubpaths: readonly string[] = [],
  secretDefKeys: ReadonlySet<string> = new Set(),
  currentIndexDepths: readonly number[] = [0],
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) =>
      sanitizeJsonSchemaNode(
        item,
        descriptions,
        currentPaths,
        inSecret,
        defInfos,
        indexSecretRules,
        relSecretSubpaths,
        secretDefKeys,
        currentIndexDepths,
      ),
    );
  }
  if (!node || typeof node !== "object") {
    return node;
  }

  const record = node as Record<string, unknown>;
  let matchedMeta:
    | { description: string; secret: boolean; sourceEnv?: string }
    | undefined;
  for (const p of currentPaths) {
    if (p && Object.hasOwn(descriptions, p)) {
      const candidate = descriptions[p];
      if (!matchedMeta || candidate.secret) {
        matchedMeta = candidate;
      }
    }
  }

  const referencedSecretDef = Array.from(collectDirectDefRefs(record)).some(
    (target) => secretDefKeys.has(target),
  );
  const isSecret =
    inSecret ||
    matchedMeta?.secret === true ||
    relSecretSubpaths.includes("") ||
    isMissingSecret(record.default);
  const hasSecretDescendant =
    !isSecret &&
    (referencedSecretDef ||
      relSecretSubpaths.length > 0 ||
      currentPaths.some(
        (cp) =>
          Object.entries(descriptions).some(
            ([descPath, descMeta]) =>
              descMeta.secret &&
              (cp === "" || descPath === cp || descPath.startsWith(`${cp}.`)),
          ) ||
          indexSecretRules.some(
            (rule) =>
              rule.secret &&
              (cp === "" ||
                rule.parentPath === cp ||
                rule.parentPath.startsWith(`${cp}.`)),
          ),
      ));
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(record)) {
    if (
      (key === "default" ||
        key === "examples" ||
        key === "const" ||
        key === "enum") &&
      (isSecret || hasSecretDescendant)
    ) {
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
        const info = defInfos.get(defKey);
        const nextPaths =
          info && info.paths.size > 0 ? Array.from(info.paths) : [""];
        const nextDepths =
          info && info.indexDepths.size > 0
            ? Array.from(info.indexDepths).sort((a, b) => a - b)
            : [0];
        nextDefs[defKey] = sanitizeJsonSchemaNode(
          defSchema,
          descriptions,
          nextPaths,
          isSecret || Boolean(info?.inSecret),
          defInfos,
          indexSecretRules,
          Array.from(info?.relSecretSubpaths ?? []),
          secretDefKeys,
          nextDepths,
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
        const nextPaths = currentPaths.map((cp) =>
          cp ? `${cp}.${propKey}` : propKey,
        );
        const nextRelSubpaths = relSecretSubpaths
          .filter((sub) => sub === propKey || sub.startsWith(`${propKey}.`))
          .map((sub) => (sub === propKey ? "" : sub.slice(propKey.length + 1)));
        nextProps[propKey] = sanitizeJsonSchemaNode(
          propSchema,
          descriptions,
          nextPaths,
          isSecret,
          defInfos,
          indexSecretRules,
          nextRelSubpaths,
          secretDefKeys,
          [0],
        );
      }
      out.properties = nextProps;
      continue;
    }
    if (
      (key === "patternProperties" || key === "dependentSchemas") &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      const nextDict: Record<string, unknown> = {};
      for (const [subKey, subSchema] of Object.entries(
        value as Record<string, unknown>,
      )) {
        const matchingRules =
          key === "patternProperties"
            ? indexSecretRules.filter(
                (rule) =>
                  rule.secret &&
                  currentPaths.includes(rule.parentPath) &&
                  currentIndexDepths.includes(rule.indexNesting ?? 0) &&
                  (rule.rawPattern === subKey ||
                    (rule.rawPattern === undefined && subKey === "")),
              )
            : [];
        const patternIsSecret =
          isSecret ||
          matchingRules.some((rule) => rule.nestedSecretSubpaths.length === 0);
        const nextRelSubpaths = Array.from(
          new Set([
            ...relSecretSubpaths,
            ...matchingRules.flatMap((rule) => rule.nestedSecretSubpaths),
          ]),
        );
        const nextDepths =
          key === "patternProperties"
            ? currentIndexDepths.map((d) => d + 1)
            : currentIndexDepths;
        nextDict[subKey] = sanitizeJsonSchemaNode(
          subSchema,
          descriptions,
          currentPaths,
          patternIsSecret,
          defInfos,
          indexSecretRules,
          nextRelSubpaths,
          secretDefKeys,
          nextDepths,
        );
      }
      out[key] = nextDict;
      continue;
    }
    if (
      key === "items" ||
      key === "additionalProperties" ||
      key === "anyOf" ||
      key === "oneOf" ||
      key === "allOf" ||
      key === "prefixItems" ||
      key === "not" ||
      key === "if" ||
      key === "then" ||
      key === "else" ||
      key === "contains" ||
      key === "propertyNames" ||
      key === "unevaluatedProperties" ||
      key === "unevaluatedItems"
    ) {
      const matchingAdditionalRules =
        key === "additionalProperties"
          ? indexSecretRules.filter(
              (rule) =>
                rule.secret &&
                rule.rawPattern === undefined &&
                currentPaths.includes(rule.parentPath) &&
                currentIndexDepths.includes(rule.indexNesting ?? 0),
            )
          : [];
      const subIsSecret =
        isSecret ||
        matchingAdditionalRules.some(
          (rule) => rule.nestedSecretSubpaths.length === 0,
        );
      const nextRelSubpaths = Array.from(
        new Set([
          ...relSecretSubpaths,
          ...matchingAdditionalRules.flatMap(
            (rule) => rule.nestedSecretSubpaths,
          ),
        ]),
      );
      const nextDepths =
        key === "additionalProperties"
          ? currentIndexDepths.map((d) => d + 1)
          : currentIndexDepths;
      out[key] = sanitizeJsonSchemaNode(
        value,
        descriptions,
        currentPaths,
        subIsSecret,
        defInfos,
        indexSecretRules,
        nextRelSubpaths,
        secretDefKeys,
        nextDepths,
      );
      continue;
    }
    out[key] = value;
  }

  if (isSecret) {
    out.writeOnly = true;
    if (matchedMeta?.sourceEnv) {
      out["x-source-env"] = matchedMeta.sourceEnv;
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
    const indexSecretRules = getSchemaIndexSecretRules(
      loaded.config.env.$schema,
    );
    const rawSchema = loaded.config.env.$schema.toJsonSchema({
      fallback: (ctx) => ctx.base,
    });
    const defInfos = collectJsonSchemaDefRefs(
      rawSchema,
      descriptions,
      indexSecretRules,
    );
    const secretDefKeys = computeSecretDefKeys(
      rawSchema,
      defInfos,
      descriptions,
      indexSecretRules,
    );
    const sanitized = sanitizeJsonSchemaNode(
      rawSchema,
      descriptions,
      [""],
      false,
      defInfos,
      indexSecretRules,
      [],
      secretDefKeys,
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
          const safeSourceEnv = variable.sourceEnv
            ? escapeCommentControlCharacters(
                variable.sourceEnv.replace(/\r\n|[\n\r\u2028\u2029]/g, " "),
              )
            : undefined;
          lines.push(
            safeSourceEnv ? `# Secret (source: ${safeSourceEnv})` : "# Secret",
          );
          lines.push(`${variable.name}=`);
        } else {
          const hasControlChars = Array.from(variable.value).some((ch) => {
            const code = ch.charCodeAt(0);
            return code <= 0x1f || code === 0x7f;
          });
          const formattedValue =
            hasControlChars || /[\r\n\s#$"'`\\]/.test(variable.value)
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

  const { descriptions, secretPaths } = resolveSchemaSecretMetadata(
    loaded.config.env.$schema,
    loaded.config.env,
  );
  const projectFilter =
    projects && projects.length > 0 ? new Set(projects) : null;
  const walkActiveSecrets = (
    value: unknown,
    curSegments: readonly string[],
    project: string,
    seen = new Set<object>(),
  ): void => {
    const curPath = curSegments.join(".");
    const isExactSecretPath =
      curPath.length > 0 && secretPaths.some((entry) => entry.path === curPath);
    if (isMissingSecret(value) || isExactSecretPath) {
      const meta = Object.hasOwn(descriptions, curPath)
        ? descriptions[curPath]
        : undefined;
      const missingEnv = isMissingSecret(value)
        ? getMissingSecretEnvName(value)
        : undefined;
      recordSecret(
        curPath,
        project,
        meta?.sourceEnv ?? missingEnv,
        meta?.description || undefined,
      );
      return;
    }
    if (!value || typeof value !== "object" || value instanceof Date) {
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        for (const item of value) {
          walkActiveSecrets(item, curSegments, project, seen);
        }
        return;
      }
      for (const [entryKey, childVal] of Object.entries(value)) {
        if (entryKey === "$schema") continue;
        walkActiveSecrets(childVal, [...curSegments, entryKey], project, seen);
      }
    } finally {
      seen.delete(value);
    }
  };

  for (const exportEntry of loaded.config.paths) {
    const project = exportEntry.project ?? "default";
    if (projectFilter && !projectFilter.has(project)) continue;
    const fileExt =
      path.extname(exportEntry.file) || path.basename(exportEntry.file);
    if (fileExt === ".env") continue;

    for (const rawKey of exportEntry.keys) {
      const cleanKey = rawKey.replace(/^\.+/, "");
      const baseSegments = cleanKey ? cleanKey.split(".") : [];
      let selectedValue: unknown;
      try {
        selectedValue =
          baseSegments.length === 0
            ? loaded.config.env
            : getValueFromPath(loaded.config.env, [...baseSegments]);
      } catch {
        continue;
      }
      walkActiveSecrets(selectedValue, baseSegments, project);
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
  const checkedSourceEnvs = new Set<string>();
  for (const entry of sorted) {
    if (!entry.sourceEnv) {
      console.log(`- ${entry.key} (inline secret without sourceEnv)`);
      continue;
    }
    checkedSourceEnvs.add(entry.sourceEnv);
    const val = getSecretValue(entry.sourceEnv);
    if (val !== undefined && val !== "") {
      console.log(`✓ ${entry.sourceEnv}`);
    } else {
      console.log(`✗ ${entry.sourceEnv} (missing)`);
      missing.push(entry.sourceEnv);
    }
  }

  const missingMarkerNames = new Set<string>();
  const collectMissingMarkers = (
    node: unknown,
    seen = new Set<object>(),
  ): void => {
    if (isMissingSecret(node)) {
      const envName = getMissingSecretEnvName(node);
      if (envName) missingMarkerNames.add(envName);
      return;
    }
    if (!node || typeof node !== "object" || node instanceof Date) return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) collectMissingMarkers(item, seen);
      return;
    }
    for (const child of Object.values(node)) {
      collectMissingMarkers(child, seen);
    }
  };
  for (const exportEntry of loaded.config.paths) {
    const project = exportEntry.project ?? "default";
    if (projectFilter && !projectFilter.has(project)) continue;
    for (const rawKey of exportEntry.keys) {
      const segments = rawKey.split(".").filter(Boolean);
      try {
        collectMissingMarkers(getValueFromPath(loaded.config.env, segments));
      } catch {}
    }
  }
  for (const markerName of Array.from(missingMarkerNames).sort()) {
    if (checkedSourceEnvs.has(markerName)) continue;
    console.log(`✗ ${markerName} (missing)`);
    missing.push(markerName);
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
    if (arg === "--rebase" || arg === "--out-dir") {
      childArgs.push(arg);
      if (i + 1 < rawArgs.length) {
        childArgs.push(path.resolve(rebaseBaseDir, rawArgs[++i]));
      }
      continue;
    }
    if (arg.startsWith("--rebase=") || arg.startsWith("--out-dir=")) {
      const eqIdx = arg.indexOf("=");
      const flag = arg.slice(0, eqIdx);
      const value = arg.slice(eqIdx + 1);
      childArgs.push(`${flag}=${path.resolve(rebaseBaseDir, value)}`);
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
  const cmd = [
    process.execPath,
    ...(INITIAL_SCRIPT_PATH ? [INITIAL_SCRIPT_PATH] : []),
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
      } catch (error) {
        console.error(
          "Error:",
          error instanceof Error ? error.message : String(error),
        );
        shutdown(1);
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

    const shutdown = (exitCode = 0) => {
      if (closed) return;
      closed = true;
      if (debounceTimer) clearTimeout(debounceTimer);
      watcher.close();
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      const childToWait = activeChild;
      if (childToWait) {
        try {
          childToWait.kill("SIGTERM");
        } catch {
          // Child already exited
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        void Promise.race([
          childToWait.exited.catch(() => undefined),
          new Promise<void>((done) => {
            timer = setTimeout(done, 3000);
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
          resolve(exitCode);
        });
        return;
      }
      resolve(exitCode);
    };

    const onSignal = () => shutdown(0);

    watcher.on("error", (error) => {
      console.error("Watch error:", error.message);
      shutdown(1);
    });

    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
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

  if (Object.keys(projects).length === 0) {
    console.log("No environment files found.");
    return;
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
    init [dir]             Initialize example environment files (default: ./envs; auto-discovered without --cwd)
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
    --cwd <path>           Directory containing *.env.ts modules (default: ., auto-detects ./envs except init/import)
    --project <name>       Project name to filter (comma-separated or repeatable; all except init/list/help/version and docs --format json-schema)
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
    --out-dir <path>       Write/compare outputs under <path>/<dirs>/<file> (resolves relative to current dir)
    --rebase <path>        Write/compare outputs under <path>/.envs/<dirs>/<file> (resolves relative to current dir)
    --flat                 Flatten outputs directly under --out-dir or --rebase (requires one of them)
    --no-env-comments      Omit generated headers and .env field comments (generate, diff --disk)
    --disk                 Compare rendered files against files on disk (diff)
    --all                  Compare every environment against disk (diff --disk)

  Kubernetes:
    --only <type>          Filter resources: all, configmap, secret, external-secret, or gitops
    --namespace <name>     Set metadata.namespace on generated resources
    --secret-store <name>  SecretStore/ClusterSecretStore name (external-secret, gitops)
    --secret-store-kind <kind>
                           ClusterSecretStore (default) or SecretStore (external-secret, gitops)
    --remote-key-prefix <prefix>
                           Override remoteRef.key prefix (external-secret, gitops)

  Docs & Import:
    --format <type>        Output format for docs: md (default), env-example, or json-schema
    --extract-secrets-yaml <path|->
                           Write detected secrets as 0600 YAML or stdout (-) during import

Examples:
  genenvs init
  genenvs import local=.env.local prod=.env.prod --cwd envs
  genenvs check
  genenvs diff local prod
  genenvs generate local --dry-run
  genenvs exec local --project api -- bun run dev
  genenvs secrets prod --verify
  genenvs kubernetes prod --project api --only gitops --namespace prod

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
  --out-dir <path>         Write outputs under <path>/<dirs>/<file> (resolves relative to current dir)
  --rebase <path>          Write outputs under <path>/.envs/<dirs>/<file> (resolves relative to current dir)
  --flat                   Flatten outputs directly under --out-dir or --rebase (requires one of them)
  --no-env-comments        Omit generated headers and .env field comments
  --allow-plaintext-secrets
                           Permit writing secret fields (enforces 0600 mode on secret files)
  --secrets-yaml <path|->  Load secrets from a YAML file or stdin (-)
  --secrets-json <path|->  Load secrets from a JSON file or stdin (-)
  --secrets-env <path|->   Load secrets from a .env file or stdin (-)
  --project <name>         Filter to project(s) (comma-separated or repeatable)
  --cwd <path>             Directory containing *.env.ts modules (default: ., auto-detects ./envs)
  -h, --help               Show help for generate

Examples:
  genenvs generate local --dry-run
  genenvs generate local --watch
  genenvs generate prod --out-dir .
  genenvs generate prod --project api --rebase ./dist --flat --no-env-comments
  sops exec-env envs/secrets.prod.enc.yaml 'bunx genenvs generate prod --allow-plaintext-secrets'
`,
  check: `
Usage:
  genenvs check [options]

Validate every *.env.ts module in --cwd against its ArkType schema, path-safety rules,
and serializers without requiring secret values.

Options:
  --project <name>         Filter to project(s) (comma-separated or repeatable)
  --cwd <path>             Directory containing *.env.ts modules (default: ., auto-detects ./envs)
  -h, --help               Show help for check

Examples:
  genenvs check
  genenvs check --project api
  genenvs check --cwd packages/api/envs --project api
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
  --out-dir <path>         Compare against <path>/<dirs>/<file> (with --disk; resolves relative to current dir)
  --rebase <path>          Compare against <path>/.envs/<dirs>/<file> (with --disk; resolves relative to current dir)
  --flat                   Flatten targets directly under --out-dir or --rebase (requires one of them, --disk)
  --no-env-comments        Match outputs generated with --no-env-comments (with --disk)
  --project <name>         Filter to project(s) (comma-separated or repeatable)
  --cwd <path>             Directory containing *.env.ts modules (default: ., auto-detects ./envs)
  -h, --help               Show help for diff

Examples:
  genenvs diff stage prod
  genenvs diff prod --disk
  genenvs diff --all --disk --rebase ./dist --flat --no-env-comments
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
  --cwd <path>             Directory containing *.env.ts modules (default: ., auto-detects ./envs)
  -h, --help               Show help for explain

Examples:
  genenvs explain prod DB_HOST
  genenvs explain prod .db.host
  genenvs explain prod DB_PASS
`,
  docs: `
Usage:
  genenvs docs <env-name> [options]

Print environment variable documentation as a Markdown table, .env.example template (from .env targets), or JSON Schema.

Options:
  --format <type>          Output format: md (default), env-example, or json-schema
  --project <name>         Filter to project(s) (not allowed with --format json-schema)
  --cwd <path>             Directory containing *.env.ts modules (default: ., auto-detects ./envs)
  -h, --help               Show help for docs

Examples:
  genenvs docs prod
  genenvs docs prod --format env-example > .env.example
  genenvs docs prod --format json-schema > env.schema.json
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
  --cwd <path>             Directory containing *.env.ts modules (default: ., auto-detects ./envs)
  -h, --help               Show help for secrets

Examples:
  genenvs secrets prod
  genenvs secrets prod --verify
  sops -d envs/secrets.prod.enc.yaml | genenvs secrets prod --secrets-yaml - --verify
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
  --cwd <path>             Directory containing *.env.ts modules (default: ., auto-detects ./envs)
  -h, --help               Show help for manifest

Examples:
  genenvs manifest prod
  sops exec-env envs/secrets.prod.enc.yaml 'bunx genenvs manifest prod --allow-plaintext-secrets'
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
                           Override remoteRef.key prefix (default: <env>/<project>; with external-secret or gitops)
  --allow-plaintext-secrets
                           Permit Secret YAML with plaintext stringData (all, secret)
  --secrets-yaml <path|->  Load secrets from a YAML file or stdin (-)
  --secrets-json <path|->  Load secrets from a JSON file or stdin (-)
  --secrets-env <path|->   Load secrets from a .env file or stdin (-)
  --project <name>         Filter to project(s) (comma-separated or repeatable)
  --cwd <path>             Directory containing *.env.ts modules (default: ., auto-detects ./envs)
  -h, --help               Show help for kubernetes

Examples:
  genenvs kubernetes prod --project api --only gitops --namespace prod --secret-store vault-backend
  genenvs kubernetes prod --project api --only configmap --namespace prod
  sops exec-env envs/secrets.prod.enc.yaml 'bunx genenvs kubernetes prod --project api --allow-plaintext-secrets | kubectl apply -f -'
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
  --cwd <path>             Directory containing *.env.ts modules (default: ., auto-detects ./envs)
  -h, --help               Show help for exec

Examples:
  genenvs exec local -- bun run dev
  genenvs exec prod --project api --secrets-yaml .secrets.prod.yaml --allow-plaintext-secrets -- bun run start
  sops -d envs/secrets.prod.enc.yaml | genenvs exec prod --secrets-yaml - --allow-plaintext-secrets -- ./server
`,
  init: `
Usage:
  genenvs init [dir] [options]

Scaffold a 4-file starter setup (base.env.ts, local.env.ts, prod.env.ts, README.md)
in <cwd>/<dir> (default: ./envs, auto-discovered without --cwd).
Fails safely without overwriting if files already exist.

Options:
  --dry-run                Preview what would be created without writing files
  --cwd <path>             Base directory for [dir] (default: .)
  -h, --help               Show help for init

Examples:
  genenvs init
  genenvs init env-examples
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
  # Requires envs/.sops.yaml (see docs/secrets.md)
  genenvs import prod=.env.prod --cwd envs --extract-secrets-yaml - | (cd envs && sops -e --filename-override secrets.prod.enc.yaml --input-type yaml --output-type yaml /dev/stdin > secrets.prod.enc.yaml)
`,
  list: `
Usage:
  genenvs list [options]

List all discovered <env>.env.ts environments grouped by project (skips base.env.ts).

Options:
  --cwd <path>             Directory containing *.env.ts modules (default: ., auto-detects ./envs)
  -h, --help               Show help for list

Examples:
  genenvs list
  genenvs list --cwd packages/api/envs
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
  let cmdIndex = -1;
  let helpBeforeCommand = false;
  for (let idx = 0; idx < args.length; idx++) {
    const token = args[idx];
    if (token === "--") break;
    if (token.startsWith("-")) {
      if (token === "--help" || token === "-h") {
        helpBeforeCommand = true;
      }
      const eqIdx = token.indexOf("=");
      const baseFlag = eqIdx > 2 ? token.slice(0, eqIdx) : token;
      if (eqIdx === -1 && VALUE_OPTIONS.has(baseFlag)) {
        idx++;
      }
      continue;
    }
    cmdIndex = idx;
    break;
  }
  if (cmdIndex === -1) {
    helpBeforeCommand = true;
  }

  let command = cmdIndex >= 0 ? args[cmdIndex] : undefined;
  const optionArgs =
    cmdIndex > 0
      ? [...args.slice(0, cmdIndex), ...args.slice(cmdIndex + 1)]
      : cmdIndex === 0
        ? args.slice(1)
        : args;
  const parsedArgs: string[] = [];
  let requestedMode: "help" | "version" | null = null;
  let hasPositionalAfterHelp = false;

  for (let i = 0; i < optionArgs.length; i++) {
    const arg = optionArgs[i];
    if (command === "exec" && arg === "--") {
      if (requestedMode === "help") {
        hasPositionalAfterHelp = true;
      }
      parsedArgs.push(...optionArgs.slice(i));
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
      if (i >= optionArgs.length) {
        throw new Error(missingMessage);
      }
      const nextValue = optionArgs[i];
      if (!allowEmptyInline && nextValue.length === 0) {
        throw new Error(missingMessage);
      }
      return nextValue;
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
      case "--out-dir":
        options.outDir = readOptionValue("--out-dir requires a directory path");
        break;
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
        requestedMode ??= "help";
        break;
      case "--version":
      case "-v":
        requestedMode ??= "version";
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(
            `Unknown option: ${arg}\nUse 'genenvs help' to see available options`,
          );
        }
        if (requestedMode === "help") {
          hasPositionalAfterHelp = true;
        }
        parsedArgs.push(arg);
    }
  }

  if (requestedMode === "version") {
    if (command || parsedArgs.length > 0) {
      throw new Error("version command does not accept positional arguments");
    }
    command = "version";
  } else if (requestedMode === "help" && !command) {
    command = "help";
  }

  if (!command) {
    throw new Error(
      "Missing command\nUse 'genenvs help' to see available commands",
    );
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

  if (options.outDir !== undefined && options.rebase !== undefined) {
    throw new Error("--out-dir and --rebase cannot be used together");
  }

  if (
    command !== "generate" &&
    !(command === "diff" && options.disk) &&
    options.outDir !== undefined
  ) {
    throw new Error("--out-dir can only be used with generate or diff --disk");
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

  // Validate that --flat is only used with --out-dir or --rebase
  if (options.flat && !options.outDir && !options.rebase) {
    throw new Error("--flat can only be used with --out-dir or --rebase");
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

  if (requestedMode === "help" && command !== "help") {
    if (
      (helpBeforeCommand && parsedArgs.length > 0) ||
      hasPositionalAfterHelp
    ) {
      throw new Error(
        "help command accepts at most one argument: help [command]",
      );
    }
    return {
      name: "help",
      description: "Show help",
      options,
      args: [command],
    };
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
    case "version":
      if (parsedArgs.length !== 0) {
        throw new Error("version command does not accept positional arguments");
      }
      return {
        name: "version",
        description: "Show version",
        options,
        args: [],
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
  await assertNoSymlinkedAncestors(process.cwd(), absPath, dir);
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
    if (
      !command.options.cwdExplicit &&
      AUTO_DISCOVER_CWD_COMMANDS.has(command.name)
    ) {
      const discoveredDir = await resolveAutoDiscoveredCwd(callerCwd);
      if (discoveredDir) {
        command.options.cwd = discoveredDir;
      }
    }
    const moduleCwd =
      command.options.cwd !== callerCwd
        ? path.resolve(callerCwd, command.options.cwd)
        : callerCwd;
    const rebaseBaseDir = callerCwd;

    // Validate and change directory if --cwd is specified (help/version/init/import don't require pre-existing chdir)
    if (
      command.name !== "import" &&
      command.name !== "init" &&
      command.name !== "help" &&
      command.name !== "version" &&
      moduleCwd !== callerCwd
    ) {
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

    if (
      command.name !== "help" &&
      command.name !== "version" &&
      !command.options.watch
    ) {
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

    // Validate --out-dir / --rebase directory if specified
    let resolvedOutputRoot: string | undefined;
    const rawTargetRoot = command.options.outDir ?? command.options.rebase;
    if (
      (command.name === "generate" ||
        (command.name === "diff" && command.options.disk)) &&
      rawTargetRoot !== undefined
    ) {
      // get absolute path
      const targetDir = path.resolve(rebaseBaseDir, rawTargetRoot);

      // Reject existing files or symlinked ancestors, but let generation create
      // directories only after the complete export plan has passed validation.
      await assertNoSymlinkedAncestors(rebaseBaseDir, targetDir, rawTargetRoot);
      try {
        const targetStat = await lstat(targetDir);
        if (targetStat.isSymbolicLink()) {
          throw new Error(`Path must not be a symbolic link: ${rawTargetRoot}`);
        }
        if (!targetStat.isDirectory()) {
          throw new Error(`Path is not a directory: ${rawTargetRoot}`);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      const useEnvsSubdir =
        command.options.rebase !== undefined && !command.options.flat;
      const envDir = useEnvsSubdir ? path.join(targetDir, ".envs") : targetDir;
      if (useEnvsSubdir) {
        await assertNoSymlinkedAncestors(targetDir, envDir, envDir);
        try {
          const envDirStat = await lstat(envDir);
          if (envDirStat.isSymbolicLink()) {
            throw new Error(`Path must not be a symbolic link: ${envDir}`);
          }
          if (!envDirStat.isDirectory()) {
            throw new Error(`Path is not a directory: ${envDir}`);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      resolvedOutputRoot = envDir;
      if (command.name === "generate" && !command.options.watch) {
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
          const envName = command.args[0];
          const baseDir = resolvedOutputRoot ?? process.cwd();
          const { config, modulePath } = await loadEnvironmentForCli(
            envName,
            process.cwd(),
          );
          try {
            await generateEnv(config, {
              dryRun: command.options.dryRun,
              envName,
              fileIndent: "  ",
              sourceModulePath: modulePath,
              outputRoot: baseDir,
              noEnvComments: command.options.noEnvComments,
              projects: command.options.projects,
              flat: command.options.flat,
              allowPlaintextSecrets: command.options.allowPlaintextSecrets,
            });
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            if (message.startsWith(`${envName}: `)) {
              throw error;
            }
            throw new Error(`${envName}: ${message}`);
          }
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
                resolvedOutputRoot ?? process.cwd(),
                command.options.projects,
                command.options.noEnvComments,
                command.options.flat,
              )
            : command.options.disk
              ? await diffEnvironmentAgainstDisk(
                  command.args[0],
                  process.cwd(),
                  resolvedOutputRoot ?? process.cwd(),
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
          moduleCwd,
          command.options.dryRun,
          command.args[0],
          callerCwd,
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
