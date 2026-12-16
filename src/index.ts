#!/usr/bin/env bun

import "./types";
import * as arktypeModule from "arktype";
import { ArkErrors, scope, type } from "arktype";
import { generateEnvByName, runCli, VERSION } from "./cli";
import { generateEnv, renderEnv } from "./render";
import {
  getSchemaDescriptions,
  makeConfig,
  makeEnv,
  minimizeKeys,
  sortObjectPaths,
  trimEnd,
  trimStart,
} from "./schema";
import { envVar, getEnvVar, secretEnv, secretEnvVar } from "./secrets";

export {
  ArkErrors,
  scope,
  type,
  VERSION,
  generateEnv,
  renderEnv,
  getSchemaDescriptions,
  makeConfig,
  makeEnv,
  minimizeKeys,
  sortObjectPaths,
  trimEnd,
  trimStart,
  envVar,
  getEnvVar,
  secretEnv,
  secretEnvVar,
  generateEnvByName,
};
export type {
  DeepPartial,
  DeepPartialReadonly,
  DotPaths,
  ExportConfig,
  ExportEnv,
  ExportEnvSchema,
  GenerateEnvByNameOptions,
  GenerateEnvOptions,
  PathsToStringProps,
  Prettify,
  RenderEnvOptions,
  RenderedEnvFile,
  RenderedEnvFormat,
  RenderedEnvVariable,
  SecretRenderPolicy,
} from "./types";

if (import.meta.main) {
  if (typeof Bun?.plugin === "function") {
    const builtinExports = {
      ArkErrors,
      scope,
      type,
      VERSION,
      generateEnv,
      renderEnv,
      getSchemaDescriptions,
      makeConfig,
      makeEnv,
      minimizeKeys,
      sortObjectPaths,
      trimEnd,
      trimStart,
      envVar,
      getEnvVar,
      secretEnv,
      secretEnvVar,
      generateEnvByName,
    };
    Bun.plugin({
      name: "genenvs-builtin-package",
      setup(build) {
        const virtualBuilder = build as typeof build & {
          module?: (
            specifier: string,
            callback: () => {
              exports: Record<string, unknown>;
              loader: "object";
            },
          ) => void;
        };
        if (typeof virtualBuilder.module === "function") {
          virtualBuilder.module("@atoc/genenvs", () => ({
            exports: builtinExports,
            loader: "object",
          }));
          virtualBuilder.module("arktype", () => ({
            exports: arktypeModule,
            loader: "object",
          }));
          return;
        }
        build.onResolve({ filter: /^@atoc\/genenvs$/ }, () => ({
          path: "@atoc/genenvs",
          namespace: "genenvs-builtin",
        }));
        build.onLoad({ filter: /.*/, namespace: "genenvs-builtin" }, () => ({
          exports: builtinExports,
          loader: "object",
        }));
        build.onResolve({ filter: /^arktype$/ }, () => ({
          path: "arktype",
          namespace: "genenvs-builtin-arktype",
        }));
        build.onLoad(
          { filter: /.*/, namespace: "genenvs-builtin-arktype" },
          () => ({
            exports: arktypeModule,
            loader: "object",
          }),
        );
      },
    });
  }
  runCli();
}
