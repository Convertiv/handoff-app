import { nodeFileTrace } from '@vercel/nft';
import spawn from 'cross-spawn';
import fs from 'fs-extra';
import path from 'path';
import readline from 'readline';
import { stripVTControlCharacters } from 'util';
import Handoff from '..';
import { resolveAiFromConfig, type AiSettings } from '../ai/connections';
import { isMcpEnabled, resolveAnonymousAccess } from '../config';
import { envReferenceNames } from '../config/from-env';
import { buildComponents } from '../pipeline/components';
import { buildPatterns } from '../pipeline/patterns';
import { resolveAssetStorageFromConfig, type ResolvedAssetStorage } from '../registry/asset-storage/resolve';
import { resolveDatabaseUrlEnv, resolveRegistryDriver } from '../registry/db/driver';
import { resolveEmailFromConfig, type EmailSettings } from '../registry/email/resolve';
import processComponents from '../transformers/preview/component/builder';
import { buildMainCss } from '../transformers/preview/component/css';
import { buildMainJS } from '../transformers/preview/component/javascript';
import type { RuntimeMode } from '../types/config';
import { formatDurationMs } from '../utils/duration';
import { Logger } from '../utils/logger';
import { getPackageVersion } from '../utils/version';
import { generateTokensApi, persistClientConfig } from './client-config';
import { ScreenBuildError } from '../screens/build/check';
import { SCREENS_GENERATED_FILES } from '../screens/build/generate';
import { generateDefaultPages, generateNavShell } from './nav-shell';
import { generateAppScreens, screenPackages, watchScreens } from './screens';
import { getAppPath, syncPublicFiles } from './paths';
import { applyWorkspaceAssets } from '../workspace-assets';
import { materializeDocsReadModel, validateReferencedArtifacts } from './static-export';
import { getVercelOutputPath, writeRegistryVercelOutput, writeStaticVercelOutput } from './vercel-output';
import {
  WatcherState,
  getRuntimeComponentsPathsToWatch,
  watchAppSource,
  watchCatalogDirectories,
  watchGlobalEntries,
  watchPages,
  watchPublicDirectory,
  watchRuntimeComponents,
  watchRuntimeConfiguration,
} from './watchers';
import { createWebSocketServer } from './websocket';
import { syncWorkspaceTokens } from '../token-sources';

/**
 * Resolved build target. Bare `handoff-app build` resolves to `static`. The
 * target — not `NODE_ENV` — drives whether Next runs a static export, so a future non-static
 * `next build` path (registry) does not get conflated with static export.
 */
export type BuildTarget = 'static' | 'registry';

/** The default build target when none is supplied on the CLI. */
export const DEFAULT_BUILD_TARGET: BuildTarget = 'static';

/**
 * Resolved packaging axis — orthogonal to {@link BuildTarget}. It
 * selects *how* the build is packaged, not *what* is built:
 *   - `standalone` → the sites-directory deliverable (`out/static` for static, the
 *     Node standalone bundle `out/registry` for registry).
 *   - `vercel`     → the Vercel Build Output API directory (`.vercel/output`) at the repo root.
 *
 * `--package` never implies a {@link BuildTarget}; it is optional and additive. When omitted, the
 * effective package is target-specific (`standalone` for both targets) so existing behavior is
 * unchanged.
 */
export type BuildPackage = 'standalone' | 'vercel';

/**
 * An expected build configuration / flow failure surfaced to the CLI — an invalid `(target,
 * package)` combination, an unsupported runtime mode for the target, or a not-yet-available
 * deliverable. These are actionable user-facing conditions, not bugs, so the CLI prints the message
 * on its own (no stack trace). Genuine/unexpected failures stay plain `Error`s and keep their stack.
 */
export class HandoffBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HandoffBuildError';
  }
}

/**
 * Resolve and validate the effective `(target, package)` pair.
 *
 * `--package` is optional and never implies a target. When omitted the effective package is
 * `standalone` for both targets (`out/static` / `out/registry`).
 * The one rejected combination is `static + standalone`: a static snapshot has no server to package
 * as a Node standalone bundle.
 */
const resolveBuildPackage = (target: BuildTarget, buildPackage?: BuildPackage): BuildPackage => {
  const resolved: BuildPackage = buildPackage ?? 'standalone';
  if (target === 'static' && buildPackage === 'standalone') {
    throw new HandoffBuildError(
      'Cannot package the static target as a Node standalone bundle (`--target static --package standalone`). ' +
        'A static snapshot has no server to run; omit `--package` for the static export, or use ' +
        '`--package vercel` for the Vercel Build Output API, or build `--target registry` for the standalone server bundle.'
    );
  }
  return resolved;
};

const escapeForSingleQuotedJsString = (value: string): string => value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

/**
 * Guard the static build target against a registry-only runtime configuration. A static export
 * builds and serves the local workspace; a `runtime.mode: 'registry'` project has no local workspace
 * to export, so the build fails clearly rather than producing an empty or misleading site.
 */
const assertStaticBuildAllowed = (handoff: Handoff): void => {
  const mode = handoff.config?.runtime?.mode ?? 'workspace';
  if (mode === 'registry') {
    throw new HandoffBuildError(
      'Cannot run the static build target with a registry-only runtime (runtime.mode: "registry"). ' +
        'The static target builds and exports the local workspace; switch runtime.mode to "workspace" ' +
        'or package the registry app with `handoff-app build --target registry`.'
    );
  }
};

/**
 * Run the Next.js production build while keeping its delayed output out of the successful CLI flow.
 * Captured output is replayed only when the child fails so compiler diagnostics remain available.
 */
const runNextBuild = async (appPath: string, target: BuildTarget, errorLabel: string): Promise<void> => {
  const startedAtMs = Date.now();
  const endProgress = Logger.progress('Building app');

  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];

  await new Promise<void>((resolve, reject) => {
    const buildProcess = spawn('npx', ['next', 'build'], {
      cwd: appPath,
      stdio: ['inherit', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        HANDOFF_BUILD_TARGET: target,
      },
    });

    buildProcess.stdout?.on('data', (chunk: Buffer) => stdout.push(Buffer.from(chunk)));
    buildProcess.stderr?.on('data', (chunk: Buffer) => stderr.push(Buffer.from(chunk)));

    let settled = false;

    const fail = (message: string): void => {
      if (settled) return;
      settled = true;

      endProgress();
      Logger.childProcessBuffer(Buffer.concat(stdout));
      Logger.childProcessBuffer(Buffer.concat(stderr));
      reject(new HandoffBuildError(message));
    };

    buildProcess.once('error', (error) => {
      fail(`${errorLabel} did not start: ${error.message}`);
    });

    buildProcess.once('close', (code, signal) => {
      if (settled) return;

      if (code === 0) {
        settled = true;
        endProgress();
        Logger.success(`Built app in ${formatDurationMs(Date.now() - startedAtMs)}`);
        resolve();
        return;
      }

      const reason = signal ? ` (${signal})` : ` (exit code ${code})`;
      fail(`${errorLabel} failed${reason}`);
    });
  });
};

/** Startup lines of `next dev` that are hidden. `runNextDev` prints its own. */
const NEXT_BANNER = /^\s*(▲ Next\.js|- (Local|Network|Environments|Experiments)\b|[✓✔] Starting|$)/;
/** An entry of the "Experiments" list. It has more indent than a status line. */
const NEXT_EXPERIMENT = /^\s{3,}[✓⨯·]\s/;

/** Lines that need no action. API and MCP clients expect some 4xx replies, so only a missing page counts as a problem. */
const isRoutineNextLine = (text: string, basePath: string): boolean => {
  if (/^○ Compiling |^✓ Compiled \/_error /.test(text)) return true;
  const request = text.match(/^[A-Z]+ (\/\S*) (\d{3}) in /);
  if (!request) return false;
  const status = Number(request[2]);
  const route = request[1].slice(basePath.length);
  const isPage = !/^\/(api|\.well-known|_next)(\/|$)/.test(route);
  return status < 500 && !(status === 404 && isPage);
};

const logNextLine = (line: string, basePath: string): void => {
  const text = stripVTControlCharacters(line).trim();
  if (!text) return;
  const [, symbol, message] = text.match(/^([✓⚠⨯])\s+(.*)$/) ?? [];
  if (isRoutineNextLine(text, basePath)) Logger.debug(text, undefined, 'next');
  else if (symbol === '✓') Logger.success(message, 'next');
  else if (symbol === '⚠') Logger.warn(message, 'next');
  else if (symbol === '⨯') Logger.error(message, undefined, 'next');
  else Logger.childProcessLine(line.replace(/^ /, ''));
};

/**
 * Run `next dev` until it exits. Prints the URLs in place of the Next.js banner, and hides routine
 * requests. Rejects when the server fails.
 */
const runNextDev = (handoff: Handoff, appPath: string): Promise<void> => {
  const port = handoff.config.app.ports?.app ?? 3000;
  const basePath = handoff.config.app.base_path ?? '';
  const urls: { local: string; network?: string } = { local: `http://localhost:${port}` };
  let isReady = false;

  const onLine = (line: string): void => {
    const text = stripVTControlCharacters(line);
    if (isReady) {
      logNextLine(line, basePath);
      return;
    }
    const url = text.match(/- (Local|Network):\s+(\S+)/);
    if (url) urls[url[1] === 'Local' ? 'local' : 'network'] = url[2];
    if (/[✓✔] Ready in/.test(text)) {
      isReady = true;
      Logger.endProgress();
      Logger.success(`Ready in ${formatDurationMs(process.uptime() * 1000)}`);
      Logger.log('');
      Logger.log(`  Local    ${urls.local}${basePath}`);
      if (urls.network) Logger.log(`  Network  ${urls.network}${basePath}`);
      Logger.log('');
      Logger.showTime();
    } else if (NEXT_BANNER.test(text) || NEXT_EXPERIMENT.test(text)) {
      Logger.debug(text, undefined, 'next');
    } else {
      Logger.childProcessLine(line);
    }
  };

  const nextProcess = spawn('npx', ['next', 'dev', '--turbopack', '--port', String(port)], {
    cwd: appPath,
    stdio: ['inherit', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'development',
      // Workspace dev is never a static export, even if a static target leaked into the environment.
      HANDOFF_BUILD_TARGET: '',
    },
  });
  for (const stream of [nextProcess.stdout, nextProcess.stderr]) {
    if (stream) readline.createInterface({ input: stream, crlfDelay: Infinity }).on('line', onLine);
  }

  return new Promise<void>((resolve, reject) => {
    nextProcess.once('error', (error) => {
      Logger.endProgress();
      reject(new HandoffBuildError(`Next.js did not start: ${error.message}`));
    });
    nextProcess.once('close', (code, signal) => {
      Logger.endProgress();
      if (code === 0 || signal === 'SIGINT' || signal === 'SIGTERM') resolve();
      else reject(new HandoffBuildError(`Next.js stopped (${signal ?? `exit code ${code}`})`));
    });
  });
};

const MIGRATE_COMMAND = 'handoff-app db:migrate';

/** Prints the output directory and the commands to run next. */
const logOutput = (handoff: Handoff, outputPath: string, nextSteps: Record<string, string> = {}): void => {
  const rows = Object.entries({ Output: path.relative(handoff.workingPath, outputPath), ...nextSteps });
  const width = Math.max(...rows.map(([label]) => label.length)) + 2;
  Logger.log('');
  for (const [label, value] of rows) Logger.log(`${`${label}:`.padEnd(width)}${value}`);
};

/** Fixed names, not project ids, so deploy paths are the same on every machine. */
export const getStaticBuildOutputPath = (handoff: Handoff): string => path.resolve(handoff.workingPath, handoff.sitesDirectory, 'static');

export const getRegistryBuildOutputPath = (handoff: Handoff): string =>
  path.resolve(handoff.workingPath, handoff.sitesDirectory, 'registry');

const commonAncestorPath = (paths: string[]): string => {
  const [first, ...rest] = paths.map((entry) => path.resolve(entry).split(path.sep));
  let shared = first;
  for (const candidate of rest) {
    const next: string[] = [];
    for (let index = 0; index < Math.min(shared.length, candidate.length) && shared[index] === candidate[index]; index += 1) {
      next.push(shared[index]);
    }
    shared = next;
  }
  return shared.join(path.sep) || path.sep;
};

/**
 * Root for Next's file tracing. Every traced path in the standalone bundle is relative to this root.
 *
 * The tracer copies only the files inside this root. It must contain the staged app (see
 * {@link getAppPath}), or Next emits no standalone bundle. It must also contain every
 * `node_modules` that the required runtime dependencies resolve from, or the bundle cannot start
 * (see {@link assertRegistryRuntimeDepsTraced}).
 *
 * `workingPath` satisfies both conditions only when handoff-app is installed in the same package as
 * the config, and nothing is hoisted above it.
 */
export const resolveRegistryTracingRoot = (handoff: Handoff): string => {
  const anchors = [path.resolve(handoff.workingPath), path.resolve(handoff.modulePath)];
  // Resolve each module instead of assuming its location. A hoisted or linked dependency otherwise
  // drops out of the trace.
  for (const moduleName of getRequiredRegistryRuntimeModules(handoff)) {
    try {
      const resolved = require.resolve(`${moduleName}/package.json`, { paths: [handoff.modulePath, handoff.workingPath] });
      anchors.push(fs.realpathSync(path.dirname(resolved)));
    } catch {
      // The assertion after assembly reports a module that does not resolve.
    }
  }
  return commonAncestorPath(anchors);
};

/**
 * Performs cleanup of the application directory by removing the existing app directory if it exists.
 */
const cleanupAppDirectory = async (handoff: Handoff): Promise<void> => {
  const appPath = getAppPath(handoff);

  // Clean project app dir
  if (fs.existsSync(appPath)) {
    await fs.remove(appPath);
  }
};

/**
 * Options controlling how the project app is staged for a build target.
 */
interface InitializeProjectAppOptions {
  /**
   * Whether to stage workspace-derived artifacts (generated tokens API + the workspace `public`
   * tree). The static target serves these from the exported site; the registry target must never
   * depend on workspace source, so it skips them and serves everything from the database instead.
   * Defaults to `true` (workspace dev/static behavior).
   */
  includeWorkspaceArtifacts?: boolean;
  /**
   * Force the runtime mode baked into the app bundle, irrespective of the source project's
   * `runtime.mode`. The registry build sets this to `registry` so the packaged artifact always runs
   * as a registry deployment even when built from a workspace-mode project (mode stays config-only
   * at runtime — it is fixed here by the build target, not inferred from the deploy environment).
   */
  runtimeModeOverride?: RuntimeMode;
}

/**
 * Prepares the project application by copying source files and configuring Next.js.
 *
 * @returns The path to the prepared application directory
 */
const initializeProjectApp = async (handoff: Handoff, options: InitializeProjectAppOptions = {}): Promise<string> => {
  const includeWorkspaceArtifacts = options.includeWorkspaceArtifacts ?? true;
  const runtimeMode = options.runtimeModeOverride ?? handoff.config?.runtime?.mode ?? 'workspace';
  const srcPath = path.resolve(handoff.modulePath, 'src', 'app');
  const appPath = getAppPath(handoff);

  // Publish tokens API (workspace-derived; skipped for the registry target which serves from the DB).
  if (includeWorkspaceArtifacts) {
    await generateTokensApi(handoff);
  }

  // Prepare project app dir
  await fs.ensureDir(appPath);
  // The screen files are always generated below. Copying their placeholders would let a concurrent
  // re-stage (the app source watcher) empty the screen list after it was generated.
  const generatedScreenFiles = new Set(SCREENS_GENERATED_FILES.map((file) => path.resolve(srcPath, file)));
  await fs.copy(srcPath, appPath, {
    overwrite: true,
    filter: (file) => !file.includes('next.config.mjs') && !generatedScreenFiles.has(path.resolve(file)),
  });
  if (includeWorkspaceArtifacts) {
    await syncPublicFiles(handoff);
  }

  // Copy custom theme CSS if it exists in the user's project
  const customThemePath = path.resolve(handoff.workingPath, 'theme.css');
  const destPath = path.resolve(appPath, 'css', 'theme.css');
  if (fs.existsSync(customThemePath)) {
    await fs.copy(customThemePath, destPath, { overwrite: true });
    Logger.debug('Using theme.css');
  } else {
    // create a empty theme.css file
    await fs.writeFile(destPath, '');
  }

  // Prepare project app configuration using stable placeholder replacement.
  const handoffProjectId = handoff.getProjectId();
  const handoffAppBasePath = handoff.config.app.base_path ?? '';
  const handoffWorkingPath = path.resolve(handoff.workingPath);
  const handoffModulePath = path.resolve(handoff.modulePath);
  const handoffExportPath = handoff.getOutputPath();
  const nextConfigPath = path.resolve(srcPath, 'next.config.mjs');
  const targetPath = path.resolve(appPath, 'next.config.mjs');
  const handoffWebsocketPort = handoff.config.app.ports?.websocket ?? 3001;
  const escapedAppBasePath = escapeForSingleQuotedJsString(handoffAppBasePath);
  const escapedProjectId = escapeForSingleQuotedJsString(handoffProjectId);
  const escapedWorkingPath = escapeForSingleQuotedJsString(handoffWorkingPath);
  const escapedModulePath = escapeForSingleQuotedJsString(handoffModulePath);
  // Baked here so the template and the assembly step use the same root.
  const escapedTracingRoot = escapeForSingleQuotedJsString(resolveRegistryTracingRoot(handoff));
  const escapedExportPath = escapeForSingleQuotedJsString(handoffExportPath);
  const escapedWebsocketPort = escapeForSingleQuotedJsString(String(handoffWebsocketPort));
  // Resolved runtime mode + registry connection inputs (names only) baked into the Next bundle so the
  // deployed registry app resolves its mode/DB env-var name without any build-machine filesystem.
  const escapedRuntimeMode = escapeForSingleQuotedJsString(runtimeMode);
  const escapedMcpEnabled = escapeForSingleQuotedJsString(String(isMcpEnabled(handoff.config)));
  // Anonymous access (on/off and limits) baked as JSON. The pause switch, HANDOFF_ANONYMOUS_DISABLED,
  // is read at request time and is deliberately not baked.
  const escapedAnonymousAccess = escapeForSingleQuotedJsString(JSON.stringify(resolveAnonymousAccess(handoff.config)));
  const escapedRegistryDriver = escapeForSingleQuotedJsString(resolveRegistryDriver(handoff.config));
  const escapedDatabaseUrlEnv = escapeForSingleQuotedJsString(resolveDatabaseUrlEnv(handoff.config));
  // Asset storage selection baked (provider + module + options JSON with `{ $env }` references).
  const assetStorage = resolveAssetStorageFromConfig(handoff.config);
  const escapedAssetStorageProvider = escapeForSingleQuotedJsString(assetStorage.provider);
  const escapedAssetStorageModule = escapeForSingleQuotedJsString(assetStorage.module ?? '');
  const escapedAssetStorageMaxInline = escapeForSingleQuotedJsString(String(assetStorage.maxInlineBytes));
  const escapedAssetStorageOptions = escapeForSingleQuotedJsString(JSON.stringify(assetStorage.options ?? {}));
  const email = resolveEmailFromConfig(handoff.config);
  const escapedEmailProvider = escapeForSingleQuotedJsString(email.provider ?? '');
  const escapedEmailFrom = escapeForSingleQuotedJsString(email.from ?? '');
  const escapedEmailModule = escapeForSingleQuotedJsString(email.module ?? '');
  const escapedEmailOptions = escapeForSingleQuotedJsString(JSON.stringify(email.options));
  // AI assistant selection baked (enabled flag + declared connections + default model). Connections
  // carry env-var names and non-secret options only; keys are read from their named env var at
  // request time, and a deployment can extend or replace the list through HANDOFF_AI_CONNECTIONS.
  const ai = resolveAiFromConfig(handoff.config);
  const escapedAiEnabled = escapeForSingleQuotedJsString(String(ai.enabled));
  const escapedAiConnections = escapeForSingleQuotedJsString(JSON.stringify(ai.connections));
  const escapedAiDefaultModel = escapeForSingleQuotedJsString(ai.defaultModel ?? '');
  const escapedScreenPackages = escapeForSingleQuotedJsString(JSON.stringify(screenPackages(handoff)));
  const placeholderValues: Record<string, string> = {
    '%HANDOFF_PROJECT_ID%': escapedProjectId,
    '%HANDOFF_APP_BASE_PATH%': escapedAppBasePath,
    '%HANDOFF_WORKING_PATH%': escapedWorkingPath,
    '%HANDOFF_MODULE_PATH%': escapedModulePath,
    '%HANDOFF_TRACING_ROOT%': escapedTracingRoot,
    '%HANDOFF_EXPORT_PATH%': escapedExportPath,
    '%HANDOFF_WEBSOCKET_PORT%': escapedWebsocketPort,
    '%HANDOFF_RUNTIME_MODE%': escapedRuntimeMode,
    '%HANDOFF_MCP_ENABLED%': escapedMcpEnabled,
    '%HANDOFF_APP_VERSION%': getPackageVersion(),
    '%HANDOFF_ANONYMOUS_ACCESS%': escapedAnonymousAccess,
    '%HANDOFF_REGISTRY_DRIVER%': escapedRegistryDriver,
    '%HANDOFF_REGISTRY_DATABASE_URL_ENV%': escapedDatabaseUrlEnv,
    '%HANDOFF_ASSET_STORAGE_PROVIDER%': escapedAssetStorageProvider,
    '%HANDOFF_ASSET_STORAGE_MODULE%': escapedAssetStorageModule,
    '%HANDOFF_ASSET_STORAGE_MAX_INLINE_BYTES%': escapedAssetStorageMaxInline,
    '%HANDOFF_ASSET_STORAGE_OPTIONS%': escapedAssetStorageOptions,
    '%HANDOFF_EMAIL_PROVIDER%': escapedEmailProvider,
    '%HANDOFF_EMAIL_FROM%': escapedEmailFrom,
    '%HANDOFF_EMAIL_MODULE%': escapedEmailModule,
    '%HANDOFF_EMAIL_OPTIONS%': escapedEmailOptions,
    '%HANDOFF_AI_ENABLED%': escapedAiEnabled,
    '%HANDOFF_AI_BAKED_CONNECTIONS%': escapedAiConnections,
    '%HANDOFF_AI_DEFAULT_MODEL%': escapedAiDefaultModel,
    '%HANDOFF_SCREEN_PACKAGES%': escapedScreenPackages,
  };
  let nextConfigContent = await fs.readFile(nextConfigPath, 'utf-8');
  for (const [placeholder, value] of Object.entries(placeholderValues)) {
    nextConfigContent = nextConfigContent.split(placeholder).join(value);
  }
  await fs.writeFile(targetPath, nextConfigContent);

  // Bake the markdown-driven navigation shell before `next build` so the docs read API can import it
  // statically (it is unreadable at runtime in the Vercel registry function). Generated for every
  // target; only registry-mode clients fetch it.
  // Registry builds must not bake workspace pages into the shell — they come from the DB at runtime.
  await generateNavShell(handoff, appPath, runtimeMode !== 'registry');
  await generateDefaultPages(handoff, appPath);

  // Screens compile into every target. A registry runs the screens it was built with; it never
  // reads their source at runtime.
  try {
    await generateAppScreens(handoff, appPath);
  } catch (error) {
    if (error instanceof ScreenBuildError) throw new HandoffBuildError(error.message);
    throw error;
  }

  return appPath;
};

/**
 * Build the Next.js documentation application for the resolved target. The `static` target builds
 * and exports the local workspace (default); the `registry` target packages the deployable dynamic
 * registry app via {@link buildRegistryApp}.
 */
const buildApp = async (
  handoff: Handoff,
  target: BuildTarget = DEFAULT_BUILD_TARGET,
  skipComponents?: boolean,
  buildPackage?: BuildPackage
): Promise<void> => {
  // Resolve + validate the (target, package) pair once, before any work.
  const resolvedPackage = resolveBuildPackage(target, buildPackage);

  if (target === 'registry') {
    await buildRegistryApp(handoff, resolvedPackage);
    return;
  }

  // A registry-only runtime has no local workspace to export — fail clearly before any work.
  assertStaticBuildAllowed(handoff);

  // Workspace token sources feed tokens.json, which the component build and the foundations read.
  await syncWorkspaceTokens(handoff);

  skipComponents = skipComponents ?? false;
  // Perform cleanup
  await cleanupAppDirectory(handoff);

  // Workspace icons and logos (`assets` config) go into the same outputs as the Figma export.
  await applyWorkspaceAssets(handoff);

  // Build components, then patterns (patterns depend on component output)
  if (!skipComponents) {
    await buildComponents(handoff);
    await buildPatterns(handoff, { listBuilt: true, failOnError: true });
  }

  // Prepare app
  const appPath = await initializeProjectApp(handoff);

  await persistClientConfig(handoff);

  // Fail before export if generated HTML references a required artifact that cannot be materialized.
  validateReferencedArtifacts(handoff);

  // Build app. The static target drives Next's `output: 'export'` via HANDOFF_BUILD_TARGET so the
  // export gate is tied to the resolved target, not to NODE_ENV.
  await runNextBuild(appPath, target, 'Next.js build');

  // Reproduce the docs read API (`/api/docs/*`) as route-shaped static files in the export output,
  // since `output: 'export'` disables the live API routes.
  const exportDir = path.resolve(appPath, 'out');
  await materializeDocsReadModel(handoff, exportDir);

  // Final assembly branches on the resolved package. `vercel` lays the materialized export
  // under `.vercel/output/static/` at the repo root (not the sites directory) — a hard Vercel
  // constraint; `standalone` keeps writing the `out/static` export.
  if (resolvedPackage === 'vercel') {
    await writeStaticVercelOutput(handoff, exportDir);
    logOutput(handoff, getVercelOutputPath(handoff));
    return;
  }

  const output = getStaticBuildOutputPath(handoff);
  await fs.remove(output);
  await fs.copy(exportDir, output);
  logOutput(handoff, output);
};

/**
 * Recursively locate the directory containing the standalone `server.js` entry, used as a fallback
 * when the deterministic (tracing-root-relative) location does not resolve — e.g. if Next changes
 * the standalone layout. Returns the first match (breadth-first), or `null` when none is found.
 */
const findStandaloneServerDir = (root: string): string | null => {
  if (!fs.existsSync(root)) {
    return null;
  }
  const queue: string[] = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const entries = fs.readdirSync(current, { withFileTypes: true });
    if (entries.some((entry) => entry.isFile() && entry.name === 'server.js')) {
      return current;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== 'node_modules') {
        queue.push(path.join(current, entry.name));
      }
    }
  }
  return null;
};

/**
 * Write a deployment guide next to the packaged registry app describing how to run it on Vercel,
 * a custom Node server, or in a container, and which env vars it requires at deploy time.
 */
const writeRegistryDeploymentReadme = async (
  outputRoot: string,
  entryRelativePath: string,
  databaseUrlEnv: string,
  ai: AiSettings,
  email: EmailSettings,
  assetStorage: ResolvedAssetStorage
): Promise<void> => {
  const serviceKeyEnvs = [...new Set(ai.connections.map((connection) => connection.apiKeyEnv).filter(Boolean))];
  const aiOptionEnvs = [...new Set(ai.connections.flatMap((connection) => envReferenceNames(connection.options ?? {})))];
  const needsKeySecret = ai.connections.some((connection) => connection.credential === 'user');
  const aiSection = !ai.enabled
    ? ''
    : `
## AI assistant

This build serves the docs assistant at \`/api/ai/*\`.

${serviceKeyEnvs.map((name) => `- \`${name}\` — API key for a declared AI connection, read at request time.`).join('\n') || '- No service-key connection is declared, so no provider key is required here.'}
${aiOptionEnvs.map((name) => `- \`${name}\` — read by a custom AI provider at request time.\n`).join('')}${needsKeySecret ? '- `HANDOFF_AI_KEY_SECRET` — a long, random secret that encrypts the API keys readers save for themselves. Readers cannot save a key without it.\n' : ''}
\`HANDOFF_AI_CONNECTIONS\` optionally carries a JSON array of connections, read at request time and
merged over the list this build baked in, keyed by \`id\`. Use it to add or repoint a provider
without rebuilding.
`;

  const assetStorageEnvs = assetStorage.provider === 'custom' ? envReferenceNames(assetStorage.options) : [];
  const emailEnvs = envReferenceNames(email.options);
  const emailSection = !email.from
    ? 'Email delivery is off because `runtime.registry.email.from` is not set. Invitation links are shown once to an administrator for manual delivery.'
    : `Invitation and password-reset emails are sent from \`${email.from}\` through the \`${email.provider}\` provider.${
        emailEnvs.length ? ` The provider reads ${emailEnvs.map((name) => `\`${name}\``).join(', ')} at request time.` : ''
      } Until the provider's settings have values, invitation links are shown once to an administrator for manual delivery.`;

  const readme = `# Handoff Registry App

A self-contained, deployable Next.js **standalone** build produced by
\`handoff-app build --target registry\`. It serves the docs read API (\`/api/docs/*\`) and the
registry API from a PostgreSQL database and the published docs read-model artifacts — it never
builds or depends on local workspace component/pattern source, and never runs a static export.

This is the [Next.js standalone output](https://nextjs.org/docs/app/api-reference/config/next-config-js/output):
\`server.js\` and the trimmed \`node_modules\` it needs sit at this directory's root, with \`public/\`
and \`.next/static/\` already copied alongside so the server serves them.

## Required environment variables (supplied at deploy time, never baked in)

- \`${databaseUrlEnv}\` — PostgreSQL/Neon connection string, read at request time.
- \`AUTH_SECRET\` — a long, random secret used to sign browser sessions.
- \`AUTH_URL\` — the canonical public registry URL, including the configured base path.
${assetStorageEnvs.map((name) => `- \`${name}\` — read by the custom asset storage provider at request time.\n`).join('')}
${emailSection}
${aiSection}
## Database migrations

Apply migrations from the \`handoff-app\` CLI as a controlled release step (e.g. in your CI/CD
pipeline) before deploying new code:

\`\`\`bash
${databaseUrlEnv}="postgres://…" handoff-app db:migrate
\`\`\`

\`db:migrate\` reads your project config + DB env vars, resolves the same database driver the app was
built with, and applies the package-owned migration set. It runs independently of \`build\` and of
starting the server, so run it as a release/one-shot job.

## Complete the one-time installation

After migrations and deployment, open \`/install\` immediately and create the initial administrator.
The installer verifies the deployment but never changes the schema. An exposed, uninstalled registry
can be claimed by its first visitor, so do not leave this step unattended.

Once installation completes, sign in and authorize a workspace. Either approve the CLI in the
browser:

\`\`\`bash
handoff-app login --url https://registry.example.com
\`\`\`

or create a token under Account > Access tokens and set it in the workspace environment:

\`\`\`bash
HANDOFF_REGISTRY_URL=https://registry.example.com
HANDOFF_REGISTRY_ACCESS_TOKEN=hnd_…
\`\`\`

Both produce the same revocable, user-owned credential. The former
\`HANDOFF_REGISTRY_API_TOKEN\` fixed server secret is no longer accepted.

## Run it (self-hosting)

Standalone is the documented artifact for self-hosting on a Node.js server, VPS, Docker, or
Kubernetes. Start the bundled server from this directory:

\`\`\`bash
${databaseUrlEnv}="postgres://…" node ${entryRelativePath}
\`\`\`

The server listens on \`PORT\` (default \`3000\`) and \`HOSTNAME\` (default \`localhost\`). **In a
container, set \`HOSTNAME=0.0.0.0\`** so the server is reachable from outside the container:

\`\`\`bash
PORT=3000 HOSTNAME=0.0.0.0 ${databaseUrlEnv}="postgres://…" node ${entryRelativePath}
\`\`\`

### Docker (sketch)

\`\`\`dockerfile
FROM node:20-alpine
WORKDIR /app
COPY . .
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000
EXPOSE 3000
CMD ["node", "${entryRelativePath}"]
\`\`\`

For multi-instance self-hosting, front \`/_next/static\` with a CDN and configure a shared
\`cacheHandler\` if you rely on ISR.

## Deploying to Vercel

Vercel does **not** use \`output: 'standalone'\` — it ignores that setting and runs its
own build, so this pre-built bundle is **not** the artifact you deploy there. For Vercel, deploy the
registry app via Vercel's Git/CLI source build (it produces and serves the dynamic app itself) and
supply the same environment variables above as project env vars. Use this standalone bundle for
containers, custom Node servers, and other non-Vercel hosts.
`;
  await fs.writeFile(path.join(outputRoot, 'README.md'), readme);
};

/**
 * Resolve the set of npm packages the packaged registry app must be able to `require`/`import` at
 * runtime, given the configured database driver. `next`/`react`/`react-dom` run the server and React
 * runtime; `drizzle-orm` backs both the request-time DB client and the migration runner; the MCP SDK
 * is only needed when `/api/mcp/` is enabled; the driver package is
 * driver-specific (the Neon serverless driver also needs `ws` for its Node WebSocket transport); the
 * SMTP email provider needs `nodemailer`.
 */
const getRequiredRegistryRuntimeModules = (handoff: Handoff): string[] => {
  const base = ['next', 'next-auth', 'react', 'react-dom', 'drizzle-orm'];
  const ai = resolveAiFromConfig(handoff.config);
  // The assistant runs the MCP tools in-process, so it needs the MCP SDK whether or not the HTTP
  // endpoint is served.
  if (isMcpEnabled(handoff.config) || ai.enabled) {
    base.push('@modelcontextprotocol/sdk');
  }
  if (ai.enabled) {
    base.push('ai', '@ai-sdk/openai-compatible');
  }
  const driver = resolveRegistryDriver(handoff.config);
  const driverModules = driver === 'neon' ? ['@neondatabase/serverless', 'ws'] : ['pg'];
  const email = resolveEmailFromConfig(handoff.config).provider === 'smtp' ? ['nodemailer'] : [];
  return [...base, ...driverModules, ...email];
};

/**
 * Build-time guard against the empty-`node_modules` regression (the artifact would otherwise boot-fail
 * with `Cannot find module 'next'` only on a real, isolated deploy). After assembly, assert every
 * required runtime module resolves under `<entryDir>/node_modules`. `fs.existsSync` follows symlinks,
 * so this also catches a dangling pnpm symlink (the hoisted link traced without its `.pnpm` target),
 * not just an absent directory.
 *
 * `handoff-app` itself is intentionally not asserted: the app inlines it via the `@handoff` alias and
 * `transpilePackages`, so it is not required by its bare specifier at runtime and may be absent.
 */
const assertRegistryRuntimeDepsTraced = (handoff: Handoff, entryDir: string): void => {
  const required = getRequiredRegistryRuntimeModules(handoff);
  const missing = required.filter((mod) => !fs.existsSync(path.join(entryDir, 'node_modules', ...mod.split('/'), 'package.json')));
  if (missing.length === 0) {
    return;
  }
  throw new HandoffBuildError(
    `The packaged registry app is missing required runtime dependencies in its bundled node_modules: ` +
      `${missing.join(', ')}. The Next file trace did not capture them, so the artifact would fail at ` +
      `startup with "Cannot find module '${missing[0]}'".\n` +
      `This usually means the runtime dependencies are installed *above* the build's tracing root ` +
      `(\`outputFileTracingRoot\`, currently the project root "${handoff.workingPath}"). In a ` +
      `workspace/monorepo the package manager may hoist them to the monorepo root; the tracing root ` +
      `must be the nearest ancestor of *both* the staged app and the resolved node_modules. Ensure ` +
      `${missing.join(', ')} are installed and resolvable from "${handoff.workingPath}".`
  );
};

const getCustomServerModules = (handoff: Handoff): string[] => {
  const assetStorage = resolveAssetStorageFromConfig(handoff.config);
  const email = resolveEmailFromConfig(handoff.config);
  const modules = [
    assetStorage.provider === 'custom' ? assetStorage.module : undefined,
    email.provider === 'custom' ? email.module : undefined,
    ...resolveAiFromConfig(handoff.config).connections.map((connection) => connection.module),
  ];
  return [...new Set(modules.filter((module): module is string => Boolean(module)))];
};

/**
 * Copy the custom server modules and every file they import into the bundle. The Next trace cannot
 * follow their variable dynamic import.
 */
const copyCustomServerModules = async (handoff: Handoff, tracingRoot: string, entryDir: string): Promise<void> => {
  const modules = getCustomServerModules(handoff);
  if (modules.length === 0) return;

  const missing = modules.filter((module) => !fs.existsSync(path.resolve(handoff.workingPath, module)));
  if (missing.length > 0) {
    throw new HandoffBuildError(`A custom server module does not exist: ${missing.map((module) => `"${module}"`).join(', ')}.`);
  }

  const files = new Set<string>();
  for (const module of modules) {
    const { fileList } = await nodeFileTrace([path.resolve(handoff.workingPath, module)], { base: tracingRoot });
    const outside = [...fileList].filter((file) => file.startsWith('..'));
    if (outside.length > 0) {
      throw new HandoffBuildError(
        `The custom server module "${module}" imports files outside the build's tracing root "${tracingRoot}": ${outside.join(', ')}. ` +
          `Install the packages it imports so that they resolve from "${handoff.workingPath}".`
      );
    }
    if ([...fileList].some((file) => file.split(path.sep).join('/').endsWith('node_modules/handoff-app/dist/index.js'))) {
      throw new HandoffBuildError(
        `The custom server module "${module}" imports "handoff-app", which loads the whole CLI. Import the define helpers from "handoff-app/providers".`
      );
    }
    fileList.forEach((file) => files.add(file));
  }

  for (const file of files) {
    const source = path.join(tracingRoot, file);
    const target = path.join(entryDir, file);
    if (await fs.lstat(target).then(() => true, () => false)) continue;
    const stat = await fs.lstat(source);
    await fs.ensureDir(path.dirname(target));
    if (stat.isSymbolicLink()) {
      // Point the link at the bundle copy of its target, not at the build machine.
      const linked = path.join(entryDir, path.relative(tracingRoot, await fs.realpath(source)));
      await fs.symlink(path.relative(path.dirname(target), linked), target);
    } else if (stat.isFile()) {
      await fs.copy(source, target);
    }
  }
};

/**
 * Lay the Next `standalone` build out as the documented standalone layout under `entryDir`: copy the
 * traced bundle, flatten the package-rooted server entry up to `entryDir`, and copy the untraced
 * static assets + public tree + resolved runtime config beside the server entry. Shared by both
 * registry deliverables — the `standalone` package emits this as `out/registry`, and the `vercel`
 * package emits it inside the Build Output API function directory.
 *
 * @returns the absolute path of the server entry (`<entryDir>/server.js`).
 */
const assembleRegistryStandalone = async (handoff: Handoff, appPath: string, standaloneRoot: string, entryDir: string): Promise<string> => {
  await fs.copy(standaloneRoot, entryDir, { overwrite: true });

  // Locate the server entry in the assembled package. Traced files keep their path relative to the
  // tracing root, so the server entry nests under the traced `node_modules`. The recursive fallback
  // skips `node_modules`, so it covers only a non-nested layout.
  const tracingRoot = resolveRegistryTracingRoot(handoff);
  const relAppDir = path.relative(tracingRoot, appPath);
  let serverDir = path.resolve(entryDir, relAppDir);
  if (!fs.existsSync(path.join(serverDir, 'server.js'))) {
    const located = findStandaloneServerDir(entryDir);
    if (!located) {
      throw new Error(
        `Could not locate the standalone "server.js" in the packaged registry app at "${entryDir}". ` +
          'The Next standalone layout may have changed.'
      );
    }
    serverDir = located;
  }

  // The project id (and the `.handoff` staging nesting) are irrelevant to the deployable artifact, so
  // flatten the server entry up to `entryDir` — the traced `node_modules` already live there.
  if (path.resolve(serverDir) !== path.resolve(entryDir)) {
    for (const entry of fs.readdirSync(serverDir)) {
      await fs.move(path.join(serverDir, entry), path.join(entryDir, entry), { overwrite: true });
    }
    // Drop the now-empty staging nesting. The entry nests under `node_modules/handoff-app/.handoff`,
    // so we must NOT remove the first path segment (`node_modules`) — that would delete every traced
    // dependency. Remove only the `.handoff` staging container (the parent of the staged app dir),
    // leaving `node_modules/` and the real `node_modules/handoff-app/` package intact.
    const stagingContainer = path.resolve(entryDir, path.relative(tracingRoot, path.dirname(appPath)));
    if (path.basename(stagingContainer) === '.handoff' && fs.existsSync(stagingContainer)) {
      await fs.remove(stagingContainer);
    }
  }

  // Static assets and the app's public tree are not traced into standalone — copy them next to the
  // server entry where the Next standalone server expects them.
  const staticSrc = path.resolve(appPath, '.next', 'static');
  if (fs.existsSync(staticSrc)) {
    await fs.copy(staticSrc, path.join(entryDir, '.next', 'static'), { overwrite: true });
  }
  const publicSrc = path.resolve(appPath, 'public');
  if (fs.existsSync(publicSrc)) {
    await fs.copy(publicSrc, path.join(entryDir, 'public'), { overwrite: true });
  }

  // Ship the resolved runtime config beside the entry so the deployed server (cwd = entry dir) can
  // read the full client config; runtime mode + DB env-var name are also baked into the bundle.
  for (const configFile of ['client.config.json', 'runtime.server.json']) {
    const src = path.resolve(appPath, configFile);
    if (fs.existsSync(src)) {
      await fs.copy(src, path.join(entryDir, configFile), { overwrite: true });
    }
  }

  // Next copies the `package.json` of the tracing root into the bundle without change. The generated
  // `server.js` is CommonJS, so an ESM manifest stops the bundle from starting. That manifest also
  // names scripts and dev dependencies that the bundle does not ship.
  const manifestPath = path.join(entryDir, 'package.json');
  const inheritedManifest: Record<string, unknown> = (await fs.pathExists(manifestPath))
    ? await fs.readJson(manifestPath).catch(() => ({}))
    : {};
  delete inheritedManifest.scripts;
  delete inheritedManifest.devDependencies;
  await fs.writeJson(manifestPath, { ...inheritedManifest, type: 'commonjs' }, { spaces: 2 });

  await copyCustomServerModules(handoff, tracingRoot, entryDir);

  // Fail loudly at build time if the trace did not capture the runtime deps, rather than shipping a
  // broken artifact that only crashes on an isolated deploy. Covers both deliverables (this is the
  // shared assembly step for `standalone` and `vercel`).
  assertRegistryRuntimeDepsTraced(handoff, entryDir);

  return path.join(entryDir, 'server.js');
};

/**
 * Package the deployable dynamic registry app.
 *
 * Unlike the static target this never builds or bundles workspace component/pattern source and the
 * resulting artifact has no workspace-source runtime dependency — it ships the app/runtime needed to
 * serve the docs read API and registry API from the database and published docs read-model
 * artifacts. Next always runs a `standalone` build (no static export); the divergence is the
 * final-assembly step driven by `buildPackage`:
 *   - `standalone` (default) → the documented Next.js standalone layout under the sites output
 *     directory (`<project>/<sitesOutputDirectory>/registry`, default `out/registry`) — a
 *     self-hosting artifact for containers, custom Node servers, and VPS, started with
 *     `node server.js`.
 *   - `vercel` → the Vercel Build Output API directory (`.vercel/output`) at the repo root: the
 *     traced bundle wrapped as a Node function plus CDN static assets and a route table.
 *
 * Mode is forced to `registry`; the database driver is honored from config (single-sourced so build
 * and `db:migrate` never diverge). No connection-string value is ever baked — only env-var *names*.
 */
const buildRegistryApp = async (handoff: Handoff, buildPackage: BuildPackage = 'standalone'): Promise<void> => {
  // The registry build target *defines* a registry deployment, so the packaged artifact always runs
  // in registry mode regardless of the source project's `runtime.mode`. Mode stays config-only at
  // runtime — it is fixed here by the build target, never inferred from the deploy environment — so
  // a workspace project can produce a registry app without flipping its own runtime mode.
  const sourceMode = handoff.config?.runtime?.mode ?? 'workspace';
  if (sourceMode !== 'registry') {
    Logger.debug(`Building in registry mode. The config sets runtime.mode to "${sourceMode}".`);
  }

  // The driver stays single-sourced from config (never flipped by the package flag), so build and
  // `db:migrate` always resolve the same one. `pg` uses long-lived TCP connections that pool poorly on
  // serverless; warn (non-fatally) so the operator points DATABASE_URL at a pooled endpoint or selects
  // the Neon driver. The connection-string value is not available at build time, so this cannot be
  // validated — it is guidance only and never fails the build.
  if (buildPackage === 'vercel' && resolveRegistryDriver(handoff.config) === 'pg') {
    Logger.warn(
      `The "pg" driver can run out of database connections on Vercel. Use a pooled connection in ${resolveDatabaseUrlEnv(handoff.config)}, ` +
        'or set runtime.registry.database.driver to "neon".'
    );
  }

  // Stage the app without any workspace-derived artifacts — the registry serves from the database.
  await cleanupAppDirectory(handoff);
  const appPath = await initializeProjectApp(handoff, {
    includeWorkspaceArtifacts: false,
    runtimeModeOverride: 'registry',
  });

  // Persist the resolved client/server runtime config so the deployed app reports registry mode and
  // resolves its DB env-var name (the connection string itself is read from that env var at runtime).
  await persistClientConfig(handoff, { runtimeModeOverride: 'registry' });

  // Remove prior registry outputs *before* tracing. Both deliverables (`out/registry` and
  // `.vercel/output`) live inside the trace root (the project root), and after this fix each contains
  // a full bundled `node_modules`. A stale prior output left in place could be swept into the new
  // trace (bundle bloat / recursive nesting), so clear both up front. The per-deliverable cleanup in
  // the assembly step remains.
  await fs.remove(getRegistryBuildOutputPath(handoff));
  await fs.remove(getVercelOutputPath(handoff));

  // Build the dynamic app. `output: 'standalone'` (driven by HANDOFF_BUILD_TARGET) traces the runtime
  // and the selected Postgres/Neon driver into a self-contained bundle — never a static export.
  await runNextBuild(appPath, 'registry', 'Registry app build');

  // Assemble the deployable package. Standalone tracing is rooted at the package (modulePath), so the
  // app's traced files land under `<relAppDir>` inside the standalone tree; static assets and public
  // files are not traced and must be copied alongside the server entry.
  const standaloneRoot = path.resolve(appPath, '.next', 'standalone');
  if (!fs.existsSync(standaloneRoot)) {
    throw new Error(
      `Registry build did not produce a standalone bundle at "${standaloneRoot}". Next emits one only ` +
        `when the app being built sits inside \`outputFileTracingRoot\` (resolved here to ` +
        `"${resolveRegistryTracingRoot(handoff)}"), so check that the staged app at "${appPath}" is ` +
        'inside that root, and that the registry build target still sets Next `output: "standalone"`.'
    );
  }

  // Final assembly branches on the resolved package. Both lay out
  // the same traced standalone bundle; they differ only in where it lands and how it is wrapped.
  if (buildPackage === 'vercel') {
    await writeRegistryVercelOutput(handoff, { appPath, standaloneRoot, assembleStandalone: assembleRegistryStandalone });
    logOutput(handoff, getVercelOutputPath(handoff), { Migrate: MIGRATE_COMMAND });
    return;
  }

  // Standalone bundle (default): the documented self-hosting layout under the sites output directory.
  const output = getRegistryBuildOutputPath(handoff);
  await fs.remove(output);
  await fs.ensureDir(output);
  const serverEntry = await assembleRegistryStandalone(handoff, appPath, standaloneRoot, output);

  // Migrations are intentionally not bundled into the artifact: they are applied from the
  // `handoff-app` source/CLI (`handoff-app db:migrate`) as a controlled release step (e.g. CI/CD),
  // never from the deployed bundle. See the generated README for the migrate-then-deploy flow.

  const entryRelativePath = path.relative(output, serverEntry).split(path.sep).join('/');
  await writeRegistryDeploymentReadme(
    output,
    entryRelativePath,
    resolveDatabaseUrlEnv(handoff.config),
    resolveAiFromConfig(handoff.config),
    resolveEmailFromConfig(handoff.config),
    resolveAssetStorageFromConfig(handoff.config)
  );

  logOutput(handoff, output, {
    Migrate: MIGRATE_COMMAND,
    Start: `node ${path.relative(handoff.workingPath, serverEntry)}`,
  });
};

/**
 * Watch the Next.js application.
 * Starts a custom dev server with Handoff-specific watchers and hot-reloading.
 */
export const watchApp = async (handoff: Handoff): Promise<void> => {
  await syncWorkspaceTokens(handoff);
  // Build the shared/global artifacts first so component/pattern preview HTML references them only
  // when present, then process components. The build cache skips the components whose files did not
  // change.
  await applyWorkspaceAssets(handoff);
  await buildMainJS(handoff);
  await buildMainCss(handoff);
  await processComponents(handoff, undefined, undefined, { listBuilt: true });

  // Build patterns after components are ready
  await buildPatterns(handoff, { listBuilt: true });

  // `runNextDev` ends the progress when the server is ready.
  Logger.progress('Starting app');
  const appPath = await initializeProjectApp(handoff);

  // Persist client configuration
  await persistClientConfig(handoff);

  // Watch app source
  watchAppSource(handoff, initializeProjectApp);

  const hostname = 'localhost';
  const port = handoff.config.app.ports?.app ?? 3000;

  // purge out cache
  const moduleOutput = path.resolve(appPath, 'out');
  if (fs.existsSync(moduleOutput)) {
    await fs.remove(moduleOutput);
    // create empty directory
    await fs.ensureDir(moduleOutput);
  }
  void runNextDev(handoff, appPath).then(
    () => process.exit(0),
    (error) => {
      Logger.error(error.message);
      process.exit(1);
    }
  );

  const wss = await createWebSocketServer(handoff.config.app.ports?.websocket ?? 3001);

  const chokidarConfig = {
    ignored: /(^|[\/\\])\../, // ignore dotfiles
    persistent: true,
    ignoreInitial: true,
  };

  const state: WatcherState = {
    busy: false,
    pendingHandlers: new Map(),
    runtimeComponentsWatcher: null,
    runtimeConfigurationWatcher: null,
    catalogDirectoriesWatcher: null,
  };

  watchPublicDirectory(handoff, wss, state, chokidarConfig);
  watchRuntimeComponents(handoff, state, getRuntimeComponentsPathsToWatch(handoff));
  watchRuntimeConfiguration(handoff, state);
  watchCatalogDirectories(handoff, state, chokidarConfig);
  watchGlobalEntries(handoff, state, chokidarConfig);
  watchPages(handoff, chokidarConfig);
  watchScreens(handoff, appPath, state);
};

/**
 * Watch the Next.js application using the standard Next.js dev server.
 * This is useful for debugging the Next.js app itself without the Handoff overlay.
 */
export const devApp = async (handoff: Handoff): Promise<void> => {
  await syncWorkspaceTokens(handoff);
  await applyWorkspaceAssets(handoff);
  Logger.progress('Starting app');
  // Prepare app
  const appPath = await initializeProjectApp(handoff);

  // Purge app cache
  const moduleOutput = path.resolve(appPath, 'out');
  if (fs.existsSync(moduleOutput)) {
    await fs.remove(moduleOutput);
  }

  // Persist client configuration
  await persistClientConfig(handoff);

  await runNextDev(handoff, appPath);
};

export default buildApp;
