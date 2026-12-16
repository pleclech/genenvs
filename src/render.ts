import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { envValueToString, serializeEnvObject } from "./env";
import { serializeJsObject, serializeJsValue } from "./js";
import {
  getValueFromPath,
  minimizeKeys,
  resolveSchemaSecretMetadata,
} from "./schema";
import {
  assertNoMissingSecrets,
  hasMissingSecret,
  pathStartsWith,
  redactSecretValue,
} from "./secrets";
import { serializeTomlObject } from "./toml";
import type {
  ExportEnv,
  ExportEnvSchema,
  GenerateEnvOptions,
  Prettify,
  RenderEnvOptions,
  RenderedEnvFile,
  RenderedEnvFormat,
  RenderedEnvVariable,
  SecretRenderPolicy,
  Writer,
} from "./types";
import { serializeYamlObject } from "./yaml";

interface SerializeOptions {
  indent?: string;
  format?: "JS" | "TS" | "YAML" | "TOML" | "ENV";
  prefix?: string;
  descriptions?: Record<string, { description: string; secret: boolean }>;
  noComments?: boolean;
}

function serializeObject(value: unknown, options: SerializeOptions): string {
  if (typeof value !== "object" || value === null) {
    return serializeJsValue(value);
  }

  const obj = value as Record<string, unknown>;
  switch (options.format) {
    case "JS":
    case "TS":
      return serializeJsObject(options.format, Object.entries(obj), options);
    case "YAML":
      return serializeYamlObject(
        obj,
        options.indent || "",
        options.descriptions,
      );
    case "TOML":
      return serializeTomlObject(obj, options.descriptions);
    case "ENV":
      return serializeEnvObject(Object.entries(obj), options);
    default:
      throw new Error(`Unsupported format: ${options.format}`);
  }
}

const SYSTEM_ANCESTOR_DIRS = new Set([
  "/tmp",
  "/var",
  "/private",
  "/private/tmp",
  "/private/var",
  "/home",
  "/Users",
]);

export async function assertNoSymlinkedAncestors(
  anchorDir: string,
  targetPath: string,
  label = targetPath,
): Promise<void> {
  const resolvedAnchor = path.resolve(anchorDir);
  const resolvedTarget = path.resolve(targetPath);
  const relative = path.relative(resolvedAnchor, resolvedTarget);

  if (
    relative !== "" &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
  ) {
    let current = resolvedAnchor;
    for (const segment of relative.split(path.sep)) {
      if (!segment || segment === ".") continue;
      current = path.join(current, segment);
      try {
        const segmentStat = await lstat(current);
        if (segmentStat.isSymbolicLink()) {
          throw new Error(
            current === resolvedTarget
              ? `${label} must not be a symbolic link (<${current}>)`
              : `${label} must not traverse a symbolic link (<${current}>)`,
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          break;
        }
        throw error;
      }
    }
    return;
  }

  const rootDir = path.parse(resolvedTarget).root;
  let current = resolvedTarget;
  while (current && current !== rootDir && !SYSTEM_ANCESTOR_DIRS.has(current)) {
    try {
      const currentStat = await lstat(current);
      if (currentStat.isSymbolicLink()) {
        throw new Error(
          current === resolvedTarget
            ? `${label} must not be a symbolic link (<${current}>)`
            : `${label} must not traverse a symbolic link (<${current}>)`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export async function validateDestinationPath(
  outputRoot: string,
  destination: string,
): Promise<void> {
  await assertNoSymlinkedAncestors(
    process.cwd(),
    outputRoot,
    `output root <${outputRoot}>`,
  );
  try {
    const rootStat = await lstat(outputRoot);
    if (rootStat.isSymbolicLink()) {
      throw new Error(
        `output root <${outputRoot}> must not be a symbolic link`,
      );
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`output root <${outputRoot}> must be a directory`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const relativePath = path.relative(outputRoot, destination);
  let currentPath = outputRoot;

  for (const segment of relativePath.split(path.sep)) {
    if (!segment) continue;
    currentPath = path.join(currentPath, segment);
    try {
      const destinationStat = await lstat(currentPath);
      if (destinationStat.isSymbolicLink()) {
        throw new Error(
          `output destination <${destination}> contains symbolic link <${currentPath}>`,
        );
      }
      if (currentPath === destination && !destinationStat.isFile()) {
        throw new Error(
          `output destination <${destination}> must be a regular file`,
        );
      }
      if (currentPath !== destination && !destinationStat.isDirectory()) {
        throw new Error(
          `output destination parent <${currentPath}> must be a directory`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}

function escapeCommentControlCharacters(value: string): string {
  return Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    const isDisallowedControl =
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f;
    return isDisallowedControl
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : character;
  }).join("");
}

function collectRenderedEnvVariables(
  value: unknown,
  valuePath: readonly string[],
  nameSegments: readonly string[],
  prefix: string | undefined,
  secretPaths: readonly { segments: readonly string[] }[],
  descriptions: Readonly<
    Record<string, { description: string; secret: boolean; sourceEnv?: string }>
  >,
  secrets: SecretRenderPolicy,
  variables: Map<string, RenderedEnvVariable>,
  seen: Set<object> = new Set(),
): void {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  ) {
    if (seen.has(value)) {
      throw new Error(
        `circular reference in ENV value at <${valuePath.join(".")}>`,
      );
    }
    const entries = Object.entries(value);
    if (entries.length > 0) {
      seen.add(value);
      try {
        for (const [key, childValue] of entries) {
          collectRenderedEnvVariables(
            childValue,
            [...valuePath, key],
            [...nameSegments, key],
            prefix,
            secretPaths,
            descriptions,
            secrets,
            variables,
            seen,
          );
        }
      } finally {
        seen.delete(value);
      }
      return;
    }
  }

  const name =
    `${prefix ? `${prefix}_` : ""}${nameSegments.join("_")}`.toUpperCase();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`invalid ENV key <${name}>`);
  }
  if (variables.has(name)) {
    throw new Error(`duplicate ENV key <${name}>`);
  }
  const secret =
    hasMissingSecret(value) ||
    secretPaths.some(
      ({ segments }) =>
        pathStartsWith(valuePath, segments) ||
        pathStartsWith(segments, valuePath),
    );
  const pathKey = valuePath.join(".");
  const metadata = Object.hasOwn(descriptions, pathKey)
    ? descriptions[pathKey]
    : undefined;
  const sourceEnv = metadata?.sourceEnv;
  const description = metadata?.description;
  variables.set(name, {
    name,
    value:
      secret && secrets === "redact" ? "[REDACTED]" : envValueToString(value),
    secret,
    ...(sourceEnv ? { sourceEnv } : {}),
    ...(description ? { description } : {}),
  });
}

/**
 * Renders environment configuration into memory without writing files.
 */
export function renderEnv<T extends ExportEnvSchema>(
  _config: Prettify<ExportEnv<T>>,
  options: RenderEnvOptions,
): readonly RenderedEnvFile[] {
  const {
    fileIndent = "",
    flat = false,
    generatedAt,
    noEnvComments = false,
    outputRoot: baseDir,
    projects: _projects,
    secrets = "error",
    sourceModulePath: modFilename,
  } = options;
  if (!(["error", "redact", "include"] as const).includes(secrets)) {
    throw new Error(`invalid secret rendering policy <${secrets}>`);
  }
  const isProjectsFiltered = _projects && _projects.length > 0;
  const projects = new Set(_projects ?? []);
  const outputRoot = path.resolve(baseDir);
  const sourceModulePath = modFilename ? path.resolve(modFilename) : undefined;
  const plannedFiles = new Map<
    string,
    {
      chunks: string[];
      format: RenderedEnvFormat;
      project: string;
      hasSecrets: boolean;
      variables?: Map<string, RenderedEnvVariable>;
    }
  >();
  const { descriptions, secretPaths } = resolveSchemaSecretMetadata(
    _config.env.$schema,
    _config.env,
  );

  const filteredConfig = _config.paths.filter((config) => {
    if (isProjectsFiltered && !projects.has(config.project ?? "default")) {
      return false;
    }
    return true;
  });

  // we need to check that all projects in the set exists
  const missingProjects = Array.from(projects).filter(
    (project) =>
      !filteredConfig.some(
        (config) => (config.project ?? "default") === project,
      ),
  );
  if (missingProjects.length > 0) {
    throw new Error(`Projects not found: ${missingProjects.join(", ")}`);
  }

  for (const config of filteredConfig) {
    if (path.isAbsolute(config.file)) {
      throw new Error(`output file path <${config.file}> must be relative`);
    }

    const file = config.file;

    let fileExt = path.extname(file);
    if (!fileExt) {
      fileExt = path.basename(file);
    }

    let fileType: "JS" | "TS" | "ENV" | "YAML" | "TOML" | "none" = "none";
    let commentPrefix = "";

    switch (fileExt) {
      case ".js":
        fileType = "JS";
        commentPrefix = "// ";
        break;
      case ".ts":
        fileType = "TS";
        commentPrefix = "// ";
        break;
      case ".env":
        fileType = "ENV";
        commentPrefix = "# ";
        break;
      case ".yaml":
      case ".yml":
        fileType = "YAML";
        commentPrefix = "# ";
        break;
      case ".toml":
        fileType = "TOML";
        commentPrefix = "# ";
        break;
      default:
        throw new Error(`unknown extension ${fileExt} for ${file}`);
    }

    const keys = minimizeKeys(config.keys);
    const stripSegments = config.stripPrefix
      ? config.stripPrefix.split(".").filter((p) => p !== "")
      : [];
    const unsafeStripSegment = stripSegments.find((segment) =>
      ["__proto__", "constructor", "prototype"].includes(segment),
    );
    if (unsafeStripSegment) {
      throw new Error(
        `unsafe path segment <${unsafeStripSegment}> in stripPrefix <${config.stripPrefix}>`,
      );
    }
    const stripDotPrefix =
      stripSegments.length > 0 ? `${stripSegments.join(".")}.` : "";
    const scopedDescriptions: typeof descriptions =
      stripDotPrefix === "" ? descriptions : Object.create(null);
    if (stripDotPrefix !== "") {
      for (const [descPath, meta] of Object.entries(descriptions)) {
        if (descPath.startsWith(stripDotPrefix)) {
          scopedDescriptions[descPath.slice(stripDotPrefix.length)] = meta;
        }
      }
    }

    for (const dir of config.dirs) {
      if (path.isAbsolute(dir)) {
        throw new Error(`output directory path <${dir}> must be relative`);
      }

      const filename = flat ? path.basename(file) : path.join(dir, file);
      const absPath = path.resolve(outputRoot, filename);
      const relativePath = path.relative(outputRoot, absPath);
      const isOutsideOutputRoot =
        relativePath === ".." ||
        relativePath.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativePath);

      if (isOutsideOutputRoot) {
        throw new Error(
          `in file "${modFilename ?? "<unknown>"}" destination <${filename}> resolving to <${absPath}> must be inside the output root <${outputRoot}>`,
        );
      }

      if (
        (sourceModulePath && absPath === sourceModulePath) ||
        path.basename(absPath).toLowerCase().endsWith(".env.ts")
      ) {
        throw new Error(
          `output destination <${absPath}> must not overwrite a .env.ts source module`,
        );
      }

      if (plannedFiles.has(absPath)) {
        throw new Error(`duplicate output destination <${absPath}>`);
      }

      const output: string[] = [];
      const variables =
        fileType === "ENV" ? new Map<string, RenderedEnvVariable>() : undefined;
      const plannedArtifact = {
        chunks: output,
        format: fileType.toLowerCase() as RenderedEnvFormat,
        project: config.project ?? "default",
        hasSecrets: false,
        variables,
      };
      plannedFiles.set(absPath, plannedArtifact);

      if (!noEnvComments) {
        let header = `file generated on: ${generatedAt.toISOString()} - do not edit all modification will be lost !\n`;

        if (config.header) {
          header = `${header}\n${config.header}`;
        }
        const tmp = header.split(/\r\n|[\n\r\u2028\u2029]/);
        for (let line of tmp) {
          line = line.trimEnd();
          if (line === "") {
            output.push("\n");
          } else {
            const safeLine = escapeCommentControlCharacters(line);
            output.push(`${commentPrefix}${safeLine}\n`);
          }
        }
      }

      let jsObject: Record<string, unknown> | null = null;
      let envObject: Record<string, unknown> | null = null;
      let yamlObject: Record<string, unknown> | null = null;
      let tomlObject: Record<string, unknown> | null = null;

      for (const key of keys) {
        const objPaths = key.split(".");
        // Remove empty segments (from leading/trailing dots)
        const cleanPaths = objPaths.filter((p) => p !== "");
        const unsafePathSegment = cleanPaths.find((segment) =>
          ["__proto__", "constructor", "prototype"].includes(segment),
        );
        if (unsafePathSegment) {
          throw new Error(
            `unsafe path segment <${unsafePathSegment}> in export key <${key}>`,
          );
        }
        const selectedSecret = secretPaths.find(
          ({ segments }) =>
            pathStartsWith(cleanPaths, segments) ||
            pathStartsWith(segments, cleanPaths),
        );
        const selectedValue = getValueFromPath(_config.env, [...cleanPaths]);
        const containsMissingSecret = hasMissingSecret(selectedValue);
        if (selectedSecret || containsMissingSecret) {
          plannedArtifact.hasSecrets = true;
        }
        if ((selectedSecret || containsMissingSecret) && secrets === "error") {
          throw new Error(
            `secret field <${selectedSecret?.path ?? cleanPaths.join(".")}> requires an explicit rendering policy`,
          );
        }
        if (secrets === "include") {
          assertNoMissingSecrets(selectedValue, cleanPaths);
        }
        const value =
          (selectedSecret || containsMissingSecret) && secrets === "redact"
            ? redactSecretValue(selectedValue, cleanPaths, secretPaths)
            : selectedValue;

        const emitEntries: Array<{
          outputPaths: string[];
          valuePath: string[];
          selected: unknown;
          rendered: unknown;
        }> = [];

        if (stripSegments.length > 0) {
          if (!pathStartsWith(cleanPaths, stripSegments)) {
            throw new Error(
              `export key <${key}> does not match stripPrefix <${config.stripPrefix}>`,
            );
          }
          if (cleanPaths.length === stripSegments.length) {
            if (
              selectedValue === null ||
              typeof selectedValue !== "object" ||
              Array.isArray(selectedValue) ||
              selectedValue instanceof Date
            ) {
              throw new Error(
                `stripPrefix <${config.stripPrefix}> cannot strip leaf key <${key}>`,
              );
            }
            const rawRecord = selectedValue as Record<string, unknown>;
            if (value === "[REDACTED]") {
              for (const [childKey, childSelected] of Object.entries(
                rawRecord,
              )) {
                if (
                  ["__proto__", "constructor", "prototype"].includes(childKey)
                ) {
                  throw new Error(
                    `unsafe path segment <${childKey}> in export key <${key}>`,
                  );
                }
                emitEntries.push({
                  outputPaths: [childKey],
                  valuePath: [...cleanPaths, childKey],
                  selected: childSelected,
                  rendered: "[REDACTED]",
                });
              }
            } else {
              if (
                value === null ||
                typeof value !== "object" ||
                Array.isArray(value) ||
                value instanceof Date
              ) {
                throw new Error(
                  `stripPrefix <${config.stripPrefix}> cannot strip leaf key <${key}>`,
                );
              }
              for (const [childKey, childRendered] of Object.entries(value)) {
                if (
                  ["__proto__", "constructor", "prototype"].includes(childKey)
                ) {
                  throw new Error(
                    `unsafe path segment <${childKey}> in export key <${key}>`,
                  );
                }
                emitEntries.push({
                  outputPaths: [childKey],
                  valuePath: [...cleanPaths, childKey],
                  selected: rawRecord[childKey],
                  rendered: childRendered,
                });
              }
            }
          } else {
            emitEntries.push({
              outputPaths: cleanPaths.slice(stripSegments.length),
              valuePath: cleanPaths,
              selected: selectedValue,
              rendered: value,
            });
          }
        } else {
          emitEntries.push({
            outputPaths: cleanPaths,
            valuePath: cleanPaths,
            selected: selectedValue,
            rendered: value,
          });
        }

        for (const entry of emitEntries) {
          const outPaths = [...entry.outputPaths];
          switch (fileType) {
            case "JS":
            case "TS":
              {
                if (!jsObject) {
                  jsObject = Object.create(null) as Record<string, unknown>;
                }
                let childObject = jsObject;
                const lastKey = outPaths.pop();
                for (const objPath of outPaths) {
                  const nextObject = (childObject[objPath] ??
                    Object.create(null)) as Record<string, unknown>;
                  childObject[objPath] = nextObject;
                  childObject = nextObject;
                }
                childObject[lastKey as keyof typeof childObject] =
                  entry.rendered;
              }
              break;
            case "ENV":
              {
                if (!envObject) {
                  envObject = Object.create(null) as Record<string, unknown>;
                }
                let childObject = envObject;
                const lastKey = outPaths[outPaths.length - 1];
                const parentPaths = outPaths.slice(0, -1);
                for (const objPath of parentPaths) {
                  const existing = childObject[objPath];
                  const nextObject =
                    existing &&
                    typeof existing === "object" &&
                    !Array.isArray(existing)
                      ? (existing as Record<string, unknown>)
                      : (Object.create(null) as Record<string, unknown>);
                  childObject[objPath] = nextObject;
                  childObject = nextObject;
                }
                if (Object.hasOwn(childObject, lastKey)) {
                  throw new Error(
                    `duplicate ENV key <${outPaths.join("_").toUpperCase()}>`,
                  );
                }
                childObject[lastKey] = entry.rendered;
                collectRenderedEnvVariables(
                  entry.selected,
                  entry.valuePath,
                  outPaths,
                  config.prefix,
                  secretPaths,
                  descriptions,
                  secrets,
                  variables as Map<string, RenderedEnvVariable>,
                );
              }
              break;
            case "YAML":
              {
                if (!yamlObject) {
                  yamlObject = Object.create(null) as Record<string, unknown>;
                }
                let childObject = yamlObject;
                const lastKey = outPaths.pop();
                for (const objPath of outPaths) {
                  const nextObject = (childObject[objPath] ??
                    Object.create(null)) as Record<string, unknown>;
                  childObject[objPath] = nextObject;
                  childObject = nextObject;
                }
                childObject[lastKey as keyof typeof childObject] =
                  entry.rendered;
              }
              break;
            case "TOML":
              {
                if (!tomlObject) {
                  tomlObject = Object.create(null) as Record<string, unknown>;
                }
                let current = tomlObject;
                const lastKey = outPaths[outPaths.length - 1];
                const parentPaths = outPaths.slice(0, -1);
                for (const objPath of parentPaths) {
                  current[objPath] =
                    current[objPath] ||
                    (Object.create(null) as Record<string, unknown>);
                  current = current[objPath] as Record<string, unknown>;
                }
                current[lastKey] = entry.rendered;
              }
              break;
          }
        }
      }

      // Write the complete JS object at once
      if (jsObject) {
        const serialized = serializeObject(jsObject, {
          format: fileType,
          indent: fileIndent,
          descriptions: scopedDescriptions,
        });
        if (serialized.trim() !== "") {
          output.push(serialized, "\n");
        }
      }

      if (envObject) {
        const serialized = serializeEnvObject(Object.entries(envObject), {
          format: "ENV",
          indent: "",
          prefix: config.prefix,
          descriptions: scopedDescriptions,
          noComments: noEnvComments,
        });
        output.push(serialized, "\n");
      }

      if (yamlObject) {
        const serialized = serializeObject(yamlObject, {
          format: "YAML",
          indent: "",
          descriptions: scopedDescriptions,
        });
        if (serialized.trim() !== "") {
          output.push(serialized, "\n");
        }
      }

      // Write the complete TOML object at once
      if (tomlObject) {
        const serialized = serializeObject(tomlObject, {
          format: "TOML",
          indent: "",
          descriptions: scopedDescriptions,
        });
        if (serialized.trim() !== "") {
          output.push(serialized, "\n");
        }
      }
    }
  }

  return Array.from(plannedFiles, ([filePath, artifact]) => ({
    path: filePath,
    content: artifact.chunks.join(""),
    project: artifact.project,
    format: artifact.format,
    ...(artifact.hasSecrets ? { hasSecrets: true } : {}),
    ...(artifact.variables
      ? { variables: Array.from(artifact.variables.values()) }
      : {}),
  }));
}

/**
 * Generates environment variable files based on configuration.
 */
export async function generateEnv<T extends ExportEnvSchema>(
  config: Prettify<ExportEnv<T>>,
  options: GenerateEnvOptions,
): Promise<void>;
/**
 * @deprecated Pass an options object (`generateEnv(config, options)`) instead.
 */
export async function generateEnv<T extends ExportEnvSchema>(
  dryRun: boolean,
  envName: string,
  config: Prettify<ExportEnv<T>>,
  fileIndent: string,
  modFilename: string,
  baseDir: string,
  testWriter?: Writer,
  noEnvComments?: boolean,
  projects?: string[],
  flat?: boolean,
  allowPlaintextSecrets?: boolean,
): Promise<void>;
export async function generateEnv<T extends ExportEnvSchema>(
  dryRunOrConfig: boolean | Prettify<ExportEnv<T>>,
  envNameOrOptions: string | GenerateEnvOptions,
  maybeConfig?: Prettify<ExportEnv<T>>,
  maybeFileIndent?: string,
  maybeModFilename?: string,
  maybeBaseDir?: string,
  maybeTestWriter?: Writer,
  maybeNoEnvComments = false,
  maybeProjects?: string[],
  maybeFlat = false,
  maybeAllowPlaintextSecrets = false,
): Promise<void> {
  const normalized: GenerateEnvOptions & { config: Prettify<ExportEnv<T>> } =
    typeof dryRunOrConfig === "object" && dryRunOrConfig !== null
      ? {
          config: dryRunOrConfig,
          ...(envNameOrOptions as GenerateEnvOptions),
        }
      : {
          dryRun: dryRunOrConfig,
          envName: envNameOrOptions as string,
          config: maybeConfig as Prettify<ExportEnv<T>>,
          fileIndent: maybeFileIndent,
          sourceModulePath: maybeModFilename,
          outputRoot: maybeBaseDir as string,
          writer: maybeTestWriter,
          noEnvComments: maybeNoEnvComments,
          projects: maybeProjects,
          flat: maybeFlat,
          allowPlaintextSecrets: maybeAllowPlaintextSecrets,
        };

  const {
    dryRun = false,
    envName,
    config,
    fileIndent = "  ",
    sourceModulePath: rawSourceModulePath,
    outputRoot: baseDir,
    writer: testWriter,
    noEnvComments = false,
    projects,
    flat = false,
    allowPlaintextSecrets = false,
  } = normalized;

  const outputRoot = path.resolve(baseDir);
  let sourceModulePath: string | undefined;
  if (rawSourceModulePath) {
    try {
      await lstat(rawSourceModulePath);
      sourceModulePath = rawSourceModulePath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const renderedFiles = renderEnv(config, {
    fileIndent,
    flat,
    generatedAt: new Date(),
    noEnvComments,
    outputRoot,
    projects,
    secrets: dryRun ? "redact" : allowPlaintextSecrets ? "include" : "error",
    sourceModulePath,
  });

  for (const renderedFile of renderedFiles) {
    await validateDestinationPath(outputRoot, renderedFile.path);
  }

  if (dryRun) {
    for (const renderedFile of renderedFiles) {
      console.log(`generating env file: ${envName} → ${renderedFile.path}`);
      await (testWriter ?? Bun.stdout).write(renderedFile.content);
    }
    return;
  }

  const stagedFiles: Array<{
    absPath: string;
    backupPath?: string;
    committed: boolean;
    hasSecrets: boolean;
    tempPath: string;
  }> = [];

  try {
    for (const renderedFile of renderedFiles) {
      const absPath = renderedFile.path;
      const hasSecrets = Boolean(renderedFile.hasSecrets);
      console.log(`generating env file: ${envName} → ${absPath}`);
      await mkdir(path.dirname(absPath), { recursive: true });
      await validateDestinationPath(outputRoot, absPath);
      const tempPath = path.join(
        path.dirname(absPath),
        `.${path.basename(absPath)}.genenvs-${crypto.randomUUID()}.tmp`,
      );
      stagedFiles.push({ absPath, committed: false, hasSecrets, tempPath });
      if (hasSecrets) {
        await writeFile(tempPath, renderedFile.content, { mode: 0o600 });
        await chmod(tempPath, 0o600);
      } else {
        await Bun.write(tempPath, renderedFile.content);
      }
    }

    for (const stagedFile of stagedFiles) {
      await validateDestinationPath(outputRoot, stagedFile.absPath);
      try {
        const targetStat = await lstat(stagedFile.absPath);
        if (!targetStat.isFile()) {
          throw new Error(
            `output destination <${stagedFile.absPath}> must be a regular file`,
          );
        }
        await chmod(
          stagedFile.tempPath,
          stagedFile.hasSecrets ? 0o600 : targetStat.mode & 0o7777,
        );
        const backupPath = `${stagedFile.absPath}.genenvs-${crypto.randomUUID()}.bak`;
        await rename(stagedFile.absPath, backupPath);
        stagedFile.backupPath = backupPath;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }

      await rename(stagedFile.tempPath, stagedFile.absPath);
      stagedFile.committed = true;
    }
  } catch (error) {
    for (const stagedFile of stagedFiles.toReversed()) {
      if (stagedFile.committed) {
        try {
          await rm(stagedFile.absPath, { force: true });
        } catch {}
      }
      if (stagedFile.backupPath) {
        try {
          await rename(stagedFile.backupPath, stagedFile.absPath);
        } catch {}
      }
      try {
        await rm(stagedFile.tempPath, { force: true });
      } catch {}
    }
    throw error;
  }

  await Promise.allSettled(
    stagedFiles.map(({ backupPath }) =>
      backupPath ? rm(backupPath, { force: true }) : Promise.resolve(),
    ),
  );
}
