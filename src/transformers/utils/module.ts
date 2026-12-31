import esbuild from 'esbuild';
import { Logger } from '../../utils/logger';
import { ModuleEvaluationResult } from '../types';
import { DEFAULT_SSR_BUILD_CONFIG, withStyleLoaders } from './build';

function createModuleBuildConfig(entryPath: string, handoff: any): esbuild.BuildOptions {
  const defaultBuildConfig: esbuild.BuildOptions = {
    ...DEFAULT_SSR_BUILD_CONFIG,
    entryPoints: [entryPath],
    // The caller reports an error. esbuild would also write it straight to the terminal.
    logLevel: 'silent',
  };

  const hookedBuildConfig = handoff.config?.hooks?.ssrBuildConfig
    ? handoff.config.hooks.ssrBuildConfig(defaultBuildConfig)
    : defaultBuildConfig;

  return withStyleLoaders(hookedBuildConfig);
}

const logWarnings = (warnings: esbuild.Message[]): void => {
  if (warnings.length === 0) return;
  esbuild.formatMessagesSync(warnings, { kind: 'warning', color: true }).forEach((message) => Logger.warn(message));
};

function evaluateBuiltModule(code: string): ModuleEvaluationResult {
  const mod: any = { exports: {} };
  const func = new Function('require', 'module', 'exports', code);
  func(require, mod, mod.exports);
  return mod;
}

/**
 * Builds and evaluates a module using esbuild
 * @param entryPath - Path to the module entry point
 * @param handoff - Handoff instance for configuration
 * @returns Module evaluation result with exports
 */
export async function buildAndEvaluateModule(
  entryPath: string, 
  handoff: any
): Promise<ModuleEvaluationResult> {
  const buildConfig = createModuleBuildConfig(entryPath, handoff);
  const build = await esbuild.build(buildConfig);
  logWarnings(build.warnings);
  const { text: code } = build.outputFiles[0];
  return evaluateBuiltModule(code);
}

/**
 * Builds and evaluates a module synchronously using esbuild.
 * Used by config/runtime code paths that must remain synchronous.
 */
export function buildAndEvaluateModuleSync(
  entryPath: string,
  handoff: any
): ModuleEvaluationResult {
  const buildConfig = createModuleBuildConfig(entryPath, handoff);
  const build = esbuild.buildSync(buildConfig);
  logWarnings(build.warnings);
  const { text: code } = build.outputFiles[0];
  return evaluateBuiltModule(code);
}
