#!/usr/bin/env bun

import "./types";
import { generateEnvByName, runCli } from "./cli";

export { ArkErrors, type } from "arktype";
export { generateEnv, renderEnv } from "./render";
export {
  getSchemaDescriptions,
  makeConfig,
  makeEnv,
  minimizeKeys,
  sortObjectPaths,
  trimEnd,
  trimStart,
} from "./schema";
export { envVar, getEnvVar, secretEnv, secretEnvVar } from "./secrets";
export type {
  DeepPartial,
  DeepPartialReadonly,
  DotPaths,
  ExportConfig,
  ExportEnv,
  ExportEnvSchema,
  PathsToStringProps,
  Prettify,
  RenderEnvOptions,
  RenderedEnvFile,
  RenderedEnvFormat,
  RenderedEnvVariable,
  SecretRenderPolicy,
} from "./types";
export { generateEnvByName };

if (import.meta.main) {
  runCli();
}
