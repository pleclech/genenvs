#!/usr/bin/env bun

import { ArkErrors } from "arktype";
import type { FileSink } from "bun";

import path from "node:path";
import { mkdir } from "node:fs/promises";

export { ArkErrors, type } from "arktype";

export type Prettify<T> = {
	[K in keyof T]: T[K];
} & {};

export type DeepPartial<T> = {
	[P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P];
};

export type DeepPartialReadonly<T> = Readonly<{
	[P in keyof T]?: T[P] extends object ? DeepPartial<T[P]> : T[P];
}>;

// Get all valid paths from an object type
type PathsToStringProps<T, K extends keyof T = keyof T> = K extends keyof T
	? T[K] extends object
		? // biome-ignore lint/suspicious/noExplicitAny: <explanation>
			T[K] extends any[]
			? K
			: K | `${K & string}.${PathsToStringProps<T[K], keyof T[K] & string>}`
		: K
	: never;

// Add leading dot and ensure paths are from actual properties
type DotPaths<T> = `.${PathsToStringProps<T> & string}`;

type ExportConfig<T extends string> = {
	file: string;
	dirs: string[];
	keys: T[]; // Will be restricted to valid dot paths
	header?: string;
};

type ExportEnv<T extends Record<string, unknown>> = {
	env: T;
	paths: Prettify<ExportConfig<DotPaths<T>>>[];
	setEnv: (env: T) => void;
};

export function trimStart(str: string, char: string): string {
	let _str = str;
	while (_str.startsWith(char)) {
		_str = _str.slice(char.length);
	}
	return _str;
}

export function trimEnd(str: string, char: string): string {
	let _str = str;
	while (_str.endsWith(char)) {
		_str = _str.slice(0, -char.length);
	}
	return _str;
}

export function makeConfig<
	T extends Record<string, unknown>,
	R extends Prettify<ExportConfig<DotPaths<T>>>,
>(env: T, ...paths: Array<R>): Prettify<ExportEnv<T>> {
	// Implementation here
	const r = {
		env,
		paths,
		setEnv<E extends T>(env: E) {
			r.env = env;
		},
	};

	return r;
}

export function makeEnv<T extends Readonly<Record<string, unknown>>>(
	schema: (v: unknown) => T | ArkErrors,
	a: DeepPartialReadonly<T>,
	...rest: DeepPartialReadonly<T>[]
): Readonly<T> {
	const tmp = structuredClone(a);
	for (const b of rest) {
		Object.assign(tmp, b);
	}

	const res = schema(tmp);
	if (res instanceof ArkErrors) {
		throw new Error(res.summary);
	}

	return res;
}

export function sortObjectPaths(paths: string[]): string[] {
	return paths.sort((a, b) => {
		const segmentsA = a.split(".");
		const segmentsB = b.split(".");

		const minLength = Math.min(segmentsA.length, segmentsB.length);

		// Compare each segment
		for (let i = 0; i < minLength; i++) {
			if (segmentsA[i] !== segmentsB[i]) {
				return segmentsA[i].localeCompare(segmentsB[i]);
			}
		}

		// If all segments match up to minLength, shorter paths come first
		return segmentsA.length - segmentsB.length;
	});
}

function getValueFromPath(o: unknown, paths: string[]): unknown {
	let p = o;

	while (paths.length > 0) {
		const path = paths.shift();
		if (path === "" || path === undefined) continue;
		if (p instanceof Object && path in p) {
			p = (p as { [key: string]: unknown })[path];
			continue;
		}
		throw new Error(`${path} not found in ${p}`);
	}

	return p;
}

export function minimizeKeys(keys: string[]): string[] {
	if (keys.length <= 1) return keys;
	const sortedKeys = sortObjectPaths(keys);

	const ret = [] as string[];

	let prevKey = "";
	for (let i = 0; i < sortedKeys.length; i++) {
		const nextKey = sortedKeys[i];

		if (nextKey === "") continue;

		const subKey = nextKey.substring(0, prevKey.length);

		if (
			prevKey === "" ||
			nextKey[prevKey.length] !== "." ||
			subKey !== prevKey
		) {
			prevKey = nextKey;
			if (prevKey[0] === ".") {
				ret.push(prevKey.substring(1));
			} else {
				ret.push(prevKey);
			}
		}
	}

	return ret;
}

export async function generateEnv<T extends Record<string, unknown>>(
	dryRun: boolean,
	_config: Prettify<ExportEnv<T>>,
	fileIndent: string,
	modFIlename: string,
	baseDir: string,
) {
	const parentDir = path.dirname(baseDir);

	const files: Record<string, FileSink> = {};

	const filesContext: Record<
		string,
		{
			groupNameWritten: Record<string, boolean>;
		}
	> = {};

	for (const config of _config.paths) {
		const file = trimStart(config.file, "/");

		let fileExt = path.extname(file);
		if (!fileExt) {
			fileExt = path.basename(file);
		}

		let fileType: "JS" | "ENV" | "YAML" | "none" = "none";
		let commentPrefix = "";

		switch (fileExt) {
			case ".js":
			case ".ts":
				fileType = "JS";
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
			default:
				throw new Error(`unknow extension ${fileExt} for ${file}`);
		}

		const keys = minimizeKeys(config.keys);

		for (let dir of config.dirs) {
			dir = `${trimEnd(dir, "/")}/`;
			const filename = `${dir}${file}`;

			const absPath = path.resolve(filename);

			let writer = files[absPath];
			let fileContext = filesContext[absPath];

			const initialized = !!writer;

			if (!initialized) {
				const absDir = path.dirname(absPath); // check that we are not going out of the parent directory
				if (!absDir.startsWith(parentDir)) {
					throw new Error(
						`in file "${modFIlename}" path <${dir}> resolving to <${absPath}> must be inside <${parentDir}>`,
					);
				}

				if (!dryRun) {
					await mkdir(absDir, { recursive: true });
				}

				const file = dryRun ? Bun.stdout : Bun.file(absPath);
				Bun.write(file, "");
				writer = file.writer();

				console.log(`creating env file: ${absPath}`);

				files[absPath] = writer;

				fileContext = {
					groupNameWritten: {},
				};

				filesContext[absPath] = fileContext;

				let header = `file generated on: ${new Date()} - do not edit all modification will be lost !\n`;

				if (config.header) {
					header = `${header}\n${config.header}`;
				}
				const tmp = header.split("\n");
				for (let line of tmp) {
					line = line.trimEnd();
					if (line === "") {
						writer.write("\n");
					} else {
						writer.write(`${commentPrefix}${line.trimEnd()}\n`);
					}
				}
			}

			let jsObject: Record<string, unknown> | null = null;

			for (const key of keys) {
				const objPaths = key.split(".");
				const value = getValueFromPath(_config.env, [...objPaths]);
				switch (fileType) {
					case "JS":
						{
							jsObject = {} as Record<string, unknown>;
							let childObject = jsObject;
							const lastKey = objPaths.pop();
							for (const objPath of objPaths) {
								const nextObject = (childObject?.[objPath] ?? {}) as Record<
									string,
									unknown
								>;
								childObject[objPath] = nextObject;
								childObject = nextObject;
							}
							childObject[lastKey as keyof typeof childObject] = value;
						}
						break;
					case "ENV":
						{
							const envKey = objPaths.join("_").toUpperCase();
							const envValue =
								typeof value === "string" ? value : JSON.stringify(value);
							writer.write(`${envKey}=${envValue}\n`);
						}
						break;
					case "YAML":
						{
							const lastKey = objPaths.pop();
							let groupName = "";
							let sIndent = "";
							for (const objPath of objPaths) {
								groupName = `${groupName}.${objPath}`;
								if (!fileContext.groupNameWritten[groupName]) {
									writer.write(`${sIndent}${objPath}:\n`);
									fileContext.groupNameWritten[groupName] = true;
								}
								sIndent += fileIndent;
							}
							let jsValue = JSON.stringify(value, null, sIndent + fileIndent);
							jsValue = `${jsValue.substring(0, jsValue.length - 1)}${sIndent}}`;
							writer.write(`${sIndent}${lastKey}: ${jsValue}\n`);
						}
						break;
				}
			}

			if (jsObject !== null) {
				writer.write(
					`export const env = ${JSON.stringify(jsObject, null, fileIndent)}`,
				);
				if (fileExt === ".ts") {
					writer.write(" as const");
				}
				writer.write(";");
			}
		}
	}
}

export async function generateEnvByName(
	dryRun: boolean,
	envName: string,
	baseDir: string,
) {
	const modName = `${envName}.env.ts`;
	const modPath = path.join(baseDir, modName);
	const mod = await import(modPath);
	const envConfig = mod.config;
	if (!envConfig) {
		throw new Error(`No config found for ${envName}`);
	}

	const absModFile = path.resolve(path.join(modPath));

	return await generateEnv(dryRun, mod.config, "  ", absModFile, baseDir);
}

if (import.meta.main) {
	const argLen = process.argv.length;
	const p1 = process.argv[2];
	switch (p1) {
		// case "create":
		// 	if (argLen < 4 || argLen > 5) {
		// 		throw new Error(
		// 			`create expect the env name as argument. (ex.: "dev") and optionally the parent env name. (ex.: "base")`,
		// 		);
		// 	}
		// 	await create(process.argv[3], process.argv?.[4]);
		// 	break;
		case "generate": {
			if (argLen < 4 || argLen > 5) {
				throw new Error(
					`generate expect the env name as argument and optional --dry-run flag. (ex.: "dev" --dry-run)`,
				);
			}
			const envName = process.argv[3];
			const dryRun = process.argv[4] === "--dry-run";
			await generateEnvByName(dryRun, envName, process.cwd());
			break;
		}
		default:
			throw new Error(`invalid command "${p1}"`);
	}
}
