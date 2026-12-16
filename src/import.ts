import { chmod, lstat, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertNoSymlinkedAncestors } from "./render";
import { serializeYamlObject } from "./yaml";

export type ParsedDotEnvEntry = {
  key: string;
  value: string;
  description?: string;
};

export type ImportOptions = Readonly<{
  inputs: readonly string[];
  cwd: string;
  inputBaseDir?: string;
  dryRun: boolean;
  project?: string;
  packageImport?: string;
  extractSecretsYaml?: string;
}>;

type InferredFieldType = "boolean" | "integer" | "number" | "string";

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_KEY_PATTERN =
  /(?:^|_)(?:SECRETS?|TOKENS?|PASS(?:WORDS?|WDS?)?|PWD|API_?KEYS?|PRIVATE_?KEYS?|ACCESS_?KEYS?|AUTH|CREDENTIALS?|JWT|SIGNING_?KEYS?|ENCRYPTION_?KEYS?|MASTER_?KEYS?|CLIENT_?SECRETS?|WEBHOOK_?SECRETS?|DATABASE_URL|DB_URL|REDIS_URL|MONGO_?URI|DSN|CERTS?|CERTIFICATES?|SSH_KEYS?)(?:$|_)/i;
const SECRET_VALUE_PATTERN =
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|^(?:gh[pousr]_|github_pat_|sk_(?:live|test)_|AKIA[0-9A-Z]{16}|xox[baprs]-)|[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@|^eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$)/;

export function unescapeDoubleQuoted(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\" || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    i++;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      case "$":
        out += "$";
        break;
      default:
        out += `\\${next}`;
        break;
    }
  }
  return out;
}

function findClosingQuoteIndex(text: string, quote: '"' | "'" | "`"): number {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === '"' && ch === "\\") {
      i++;
      continue;
    }
    if (ch === quote) return i;
  }
  return -1;
}

function stripUnquotedInlineComment(raw: string): string {
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

export function parseDotEnv(content: string): ParsedDotEnvEntry[] {
  const normalizedContent = content.startsWith("\uFEFF")
    ? content.slice(1)
    : content;
  const lines = normalizedContent.split(/\r\n|\n|\r/);
  const entries = new Map<string, ParsedDotEnvEntry>();
  let pendingComments: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed === "") {
      pendingComments = [];
      continue;
    }
    if (trimmed.startsWith("#")) {
      pendingComments.push(trimmed.replace(/^#\s?/, ""));
      continue;
    }

    const match = line.match(
      /^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=(.*)$/,
    );
    if (!match) {
      throw new Error(`invalid .env syntax at line ${i + 1}`);
    }

    const key = match[1];
    if (!ENV_KEY_PATTERN.test(key) || UNSAFE_KEYS.has(key)) {
      throw new Error(`unsafe or invalid .env key at line ${i + 1}`);
    }

    const rawRhs = match[2].trimStart();
    let value: string;

    if (
      rawRhs.startsWith('"') ||
      rawRhs.startsWith("'") ||
      rawRhs.startsWith("`")
    ) {
      const quote = rawRhs[0] as '"' | "'" | "`";
      let segment = rawRhs.slice(1);
      const collected: string[] = [];

      while (true) {
        const closeIndex = findClosingQuoteIndex(segment, quote);
        if (closeIndex !== -1) {
          collected.push(segment.slice(0, closeIndex));
          const trailing = segment.slice(closeIndex + 1).trim();
          if (trailing !== "" && !trailing.startsWith("#")) {
            throw new Error(
              `unexpected trailing characters after quoted value for key <${key}>`,
            );
          }
          break;
        }
        collected.push(segment);
        i++;
        if (i >= lines.length) {
          throw new Error(`unterminated quoted value for key <${key}>`);
        }
        segment = lines[i];
      }

      const joined = collected.join("\n");
      value = quote === '"' ? unescapeDoubleQuoted(joined) : joined;
    } else {
      value = stripUnquotedInlineComment(rawRhs);
    }

    const description =
      pendingComments.length > 0 ? pendingComments.join("\n") : undefined;
    pendingComments = [];

    const existing = entries.get(key);
    entries.set(key, {
      key,
      value,
      description: description ?? existing?.description,
    });
  }

  return Array.from(entries.values());
}

export function isLikelySecret(
  key: string,
  values: readonly string[],
): boolean {
  if (SECRET_KEY_PATTERN.test(key)) return true;
  return values.some((value) => {
    if (SECRET_VALUE_PATTERN.test(value)) return true;
    for (const line of value.split(/\r\n|\n|\r/)) {
      if (!line) continue;
      if (SECRET_VALUE_PATTERN.test(line)) return true;
      for (const token of line.split(/[\s,;="']+/).filter(Boolean)) {
        if (SECRET_VALUE_PATTERN.test(token)) return true;
      }
    }
    return false;
  });
}

export function inferFieldType(values: readonly string[]): InferredFieldType {
  if (values.length === 0 || values.some((value) => value.length === 0)) {
    return "string";
  }

  if (
    values.every((value) => {
      const lower = value.toLowerCase();
      return lower === "true" || lower === "false";
    })
  ) {
    return "boolean";
  }

  if (
    values.every(
      (value) =>
        /^(?:0|-?[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)),
    )
  ) {
    return "integer";
  }

  if (
    values.every(
      (value) =>
        (/^(?:0|-?[1-9]\d*)\.\d+$/.test(value) &&
          Number.isFinite(Number(value))) ||
        (/^(?:0|-?[1-9]\d*)$/.test(value) &&
          Number.isSafeInteger(Number(value))),
    )
  ) {
    return "number";
  }

  return "string";
}

function parseTypedValue(
  raw: string,
  fieldType: InferredFieldType,
): string | number | boolean {
  switch (fieldType) {
    case "boolean":
      return raw.toLowerCase() === "true";
    case "integer":
    case "number":
      return Number(raw);
    case "string":
      return raw;
  }
}

function deriveEnvName(filePath: string): string {
  const base = path.basename(filePath);
  if (
    base === ".env" ||
    base === ".env.example" ||
    base === ".env.sample" ||
    base === ".env.template"
  ) {
    return "local";
  }
  if (base.startsWith(".env.")) {
    const suffix = base.slice(".env.".length);
    if (suffix && suffix !== "base") return suffix;
  }
  if (base.endsWith(".env")) {
    const prefix = base.slice(0, -".env".length);
    if (prefix && prefix !== "base") return prefix;
  }
  return "local";
}

function validateEnvName(envName: string): void {
  if (
    envName.length === 0 ||
    envName === "." ||
    envName === ".." ||
    envName === "base" ||
    envName.includes("/") ||
    envName.includes("\\") ||
    envName.includes("\0")
  ) {
    throw new Error(`invalid imported environment name <${envName}>`);
  }
}

function toIdentifier(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "_");
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function resolveInputPath(
  filePath: string,
  inputBaseDir: string,
  cwd: string,
): Promise<string> {
  if (path.isAbsolute(filePath)) {
    return filePath;
  }
  const fromCaller = path.resolve(inputBaseDir, filePath);
  if (await pathExists(fromCaller)) {
    return fromCaller;
  }
  if (inputBaseDir !== cwd) {
    const fromCwd = path.resolve(cwd, filePath);
    if (await pathExists(fromCwd)) {
      return fromCwd;
    }
  }
  return fromCaller;
}

async function validateImportTargetDir(
  cwd: string,
  inputBaseDir: string,
): Promise<void> {
  await assertNoSymlinkedAncestors(inputBaseDir, cwd, `Cannot import: ${cwd}`);
  try {
    const targetStat = await lstat(cwd);
    if (targetStat.isSymbolicLink()) {
      throw new Error(`Cannot import: ${cwd} must not be a symbolic link`);
    }
    if (!targetStat.isDirectory()) {
      throw new Error(`Cannot import: ${cwd} is not a directory`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function parseInputSpec(
  spec: string,
  inputBaseDir: string,
  cwd: string,
): Promise<{ envName: string; filePath: string }> {
  const eqIndex = spec.indexOf("=");
  const envPrefix = eqIndex > 0 ? spec.slice(0, eqIndex) : "";
  const literalExists =
    (await pathExists(path.resolve(inputBaseDir, spec))) ||
    (inputBaseDir !== cwd && (await pathExists(path.resolve(cwd, spec))));
  if (
    eqIndex > 0 &&
    !envPrefix.includes("/") &&
    !envPrefix.includes("\\") &&
    !literalExists
  ) {
    const filePath = spec.slice(eqIndex + 1);
    if (!filePath) {
      throw new Error(`missing file path for environment <${envPrefix}>`);
    }
    validateEnvName(envPrefix);
    return { envName: envPrefix, filePath };
  }
  const envName = deriveEnvName(spec);
  validateEnvName(envName);
  return { envName, filePath: spec };
}

export async function runImport(options: ImportOptions): Promise<void> {
  const {
    inputs,
    cwd,
    inputBaseDir = cwd,
    dryRun,
    project,
    packageImport = "@atoc/genenvs",
    extractSecretsYaml,
  } = options;

  if (inputs.length === 0) {
    throw new Error("import requires at least one input .env file");
  }
  if (extractSecretsYaml !== undefined && inputs.length > 1) {
    throw new Error(
      "--extract-secrets-yaml requires a single imported environment",
    );
  }
  if (extractSecretsYaml !== undefined && extractSecretsYaml.trim() === "") {
    throw new Error(
      "--extract-secrets-yaml requires a file path or - for stdout",
    );
  }

  await validateImportTargetDir(cwd, inputBaseDir);

  const parsedInputs: Array<{
    envName: string;
    filePath: string;
    entries: Map<string, ParsedDotEnvEntry>;
  }> = [];
  const seenEnvNames = new Set<string>();

  for (const spec of inputs) {
    const { envName, filePath } = await parseInputSpec(spec, inputBaseDir, cwd);
    if (seenEnvNames.has(envName)) {
      throw new Error(`duplicate imported environment name <${envName}>`);
    }
    seenEnvNames.add(envName);

    const absPath = await resolveInputPath(filePath, inputBaseDir, cwd);
    const rawContent = await Bun.file(absPath).text();
    const parsedList = parseDotEnv(rawContent);
    const entryMap = new Map<string, ParsedDotEnvEntry>();
    for (const entry of parsedList) {
      entryMap.set(entry.key, entry);
    }
    parsedInputs.push({ envName, filePath: absPath, entries: entryMap });
  }

  const orderedKeys: string[] = [];
  const seenKeys = new Set<string>();
  for (const input of parsedInputs) {
    for (const key of input.entries.keys()) {
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        orderedKeys.push(key);
      }
    }
  }

  if (orderedKeys.length === 0) {
    throw new Error("no environment variables found in imported file(s)");
  }

  const keyPlans = orderedKeys.map((key) => {
    const values = parsedInputs
      .map((input) => input.entries.get(key)?.value)
      .filter((value): value is string => value !== undefined);
    const description = parsedInputs
      .map((input) => input.entries.get(key)?.description)
      .find((desc): desc is string => Boolean(desc));
    const secret = isLikelySecret(key, values);
    const fieldType: InferredFieldType = secret
      ? "string"
      : inferFieldType(values);
    const baseDefault = secret
      ? undefined
      : parseTypedValue(values[0], fieldType);
    return { key, description, secret, fieldType, baseDefault };
  });

  const hasSecrets = keyPlans.some((plan) => plan.secret);
  const baseImports = [
    ...(hasSecrets ? ["secretEnv"] : []),
    "makeConfig",
    "makeEnv",
    "type",
  ].join(", ");

  const schemaLines = keyPlans.map((plan) => {
    if (plan.secret) {
      const args = plan.description
        ? `${JSON.stringify(plan.key)}, ${JSON.stringify(plan.description)}`
        : JSON.stringify(plan.key);
      return `  ${plan.key}: secretEnv(${args}),`;
    }
    const typeName =
      plan.fieldType === "integer" ? "number.integer" : plan.fieldType;
    const descChain = plan.description
      ? `.describe(${JSON.stringify(plan.description)})`
      : "";
    return `  ${plan.key}: type(${JSON.stringify(typeName)})${descChain}.default(${JSON.stringify(plan.baseDefault)}),`;
  });

  const keyPaths = orderedKeys.map((key) => JSON.stringify(`.${key}`));
  const keysBlock =
    keyPaths.length > 4
      ? `[\n${keyPaths.map((keyPath) => `    ${keyPath},`).join("\n")}\n  ]`
      : `[${keyPaths.join(", ")}]`;
  const projectLine = project ? `\n  project: ${JSON.stringify(project)},` : "";

  const baseContent = `import { ${baseImports} } from ${JSON.stringify(packageImport)};

export const EnvSchema = type({
${schemaLines.join("\n")}
});

export const baseEnv = makeEnv(EnvSchema, {});

export const config = makeConfig(baseEnv, {${projectLine}
  file: ".env",
  dirs: ["."],
  keys: ${keysBlock},
});
`;

  const outputFiles: Array<{ name: string; path: string; content: string }> = [
    {
      name: "base.env.ts",
      path: path.join(cwd, "base.env.ts"),
      content: baseContent,
    },
  ];

  for (const input of parsedInputs) {
    const envVarIdent = `${toIdentifier(input.envName)}Env`;
    const overrideLines: string[] = [];
    for (const plan of keyPlans) {
      if (plan.secret) continue;
      const entry = input.entries.get(plan.key);
      if (!entry) continue;
      const typedValue = parseTypedValue(entry.value, plan.fieldType);
      if (typedValue !== plan.baseDefault) {
        overrideLines.push(`  ${plan.key}: ${JSON.stringify(typedValue)},`);
      }
    }

    const overridesBlock =
      overrideLines.length === 0 ? "{}" : `{\n${overrideLines.join("\n")}\n}`;

    const envContent = `import { makeEnv } from ${JSON.stringify(packageImport)};
import { EnvSchema, baseEnv, config as baseConfig } from "./base.env";

export const ${envVarIdent} = makeEnv(EnvSchema, baseEnv, ${overridesBlock});

export const config = baseConfig.withEnv(${envVarIdent});
`;

    outputFiles.push({
      name: `${input.envName}.env.ts`,
      path: path.join(cwd, `${input.envName}.env.ts`),
      content: envContent,
    });
  }

  for (const file of outputFiles) {
    try {
      await lstat(file.path);
      throw new Error(`Cannot import: ${file.path} already exists`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  const secretKeys = keyPlans
    .filter((plan) => plan.secret)
    .map((plan) => plan.key);

  const extractedSecrets = Object.create(null) as Record<string, string>;
  const extractedKeys: string[] = [];
  if (extractSecretsYaml !== undefined) {
    for (const key of [...secretKeys].sort((a, b) => a.localeCompare(b))) {
      const value = parsedInputs[0].entries.get(key)?.value;
      if (value !== undefined && value !== "") {
        extractedSecrets[key] = value;
        extractedKeys.push(key);
      }
    }
  }

  const secretOutPath =
    extractSecretsYaml !== undefined && extractSecretsYaml !== "-"
      ? path.resolve(inputBaseDir, extractSecretsYaml)
      : undefined;

  if (secretOutPath) {
    await assertNoSymlinkedAncestors(
      inputBaseDir,
      secretOutPath,
      `Cannot extract secrets: ${secretOutPath}`,
    );
    if (outputFiles.some((file) => path.resolve(file.path) === secretOutPath)) {
      throw new Error(
        `Cannot extract secrets: ${secretOutPath} conflicts with a generated module`,
      );
    }
    try {
      await lstat(secretOutPath);
      throw new Error(
        `Cannot extract secrets: ${secretOutPath} already exists`,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  const logStatus =
    extractSecretsYaml === "-"
      ? (message: string) => console.error(message)
      : (message: string) => console.log(message);

  if (dryRun) {
    for (const file of outputFiles) {
      logStatus(`Would create ${file.path}:`);
      logStatus(file.content);
    }
    if (secretKeys.length > 0) {
      logStatus(
        `Detected ${secretKeys.length} secret variable(s) (not written in plaintext): ${secretKeys.join(", ")}`,
      );
    }
    if (extractSecretsYaml !== undefined) {
      logStatus(
        extractedKeys.length > 0
          ? `Would extract ${extractedKeys.length} secret(s) to ${extractSecretsYaml}: ${extractedKeys.join(", ")}`
          : "No non-empty secret values to extract.",
      );
    }
    return;
  }

  await mkdir(cwd, { recursive: true });
  for (const file of outputFiles) {
    await Bun.write(file.path, file.content);
    logStatus(`Created: ${file.path}`);
  }

  if (secretKeys.length > 0) {
    logStatus(
      `\nDetected ${secretKeys.length} secret variable(s) mapped to secretEnv(...) without plaintext values:`,
    );
    logStatus(`  ${secretKeys.join(", ")}`);
  }

  if (extractSecretsYaml !== undefined) {
    if (extractedKeys.length === 0) {
      logStatus("No non-empty secret values to extract.");
    } else {
      const yamlContent = `${serializeYamlObject(extractedSecrets)}\n`;
      if (extractSecretsYaml === "-") {
        process.stdout.write(yamlContent);
      } else if (secretOutPath) {
        await mkdir(path.dirname(secretOutPath), { recursive: true });
        await writeFile(secretOutPath, yamlContent, {
          mode: 0o600,
          flag: "wx",
        });
        await chmod(secretOutPath, 0o600);
        logStatus(
          `Extracted ${extractedKeys.length} secret(s) (mode 0600): ${secretOutPath}`,
        );
      }
    }
  }
}
