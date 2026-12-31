import esbuild from 'esbuild';
import { STYLE_IMPORT_LOADERS } from '../transformers/utils/build';
import fs from 'fs-extra';
import { createRequire } from 'module';
import path from 'path';
import {
  createImplementationPlaceholder,
  implementationToSkip,
  isInsideDirectory,
  normalizeCatalogItem,
  orderPreviews,
  readExportOrder,
  resolvePropertySource,
  type CatalogNormalizeResult,
} from '../catalog';
import { RUNTIME_PACKAGES } from '../catalog/renderers';
import { HOME_PAGE_ID, HOME_PAGE_PATH } from '../registry/content-kinds';
import { ComponentListObject } from '../transformers/preview/types';
import { describeBuildError } from '../transformers/utils/build-errors';
import { createCsfStoryPreviews } from '../transformers/utils/csf';
import { buildAndEvaluateModuleSync } from '../transformers/utils/module';
import { ResolvedConfig, ConfigFileEntry, RuntimeConfig } from '../types/config';
import { formatNames } from '../utils/duration';
import { Logger } from '../utils/logger';
import { parseMarkdown } from '../utils/markdown';
import { collectPageSlugSegments } from '../utils/pages';
import { normalizePathForCompare } from '../utils/path';
import { normalizePageDeclaration } from './normalizers/page';

/**
 * Handoff instance shape needed by initRuntimeConfig.
 * Avoids importing the full Handoff class to prevent circular deps.
 */
interface HandoffContext {
  config: ResolvedConfig;
  workingPath: string;
  modulePath: string;
}

type DeclarationResolution = {
  fileName: string;
};

/** `.tsx`/`.jsx` are accepted so a preview can write its `render` as JSX. */
const DECLARATION_EXTENSIONS = ['tsx', 'ts', 'jsx', 'js', 'cjs'] as const;

const getDeclarationFiles = (componentBaseName: string): string[] =>
  DECLARATION_EXTENSIONS.map((ext) => `${componentBaseName}.handoff.${ext}`);

const findPreferredDeclaration = (componentDir: string, componentBaseName: string): string | undefined => {
  const exactCandidates = getDeclarationFiles(componentBaseName);
  const exactMatch = exactCandidates.find((candidate) => fs.existsSync(path.resolve(componentDir, candidate)));
  if (exactMatch) return exactMatch;

  const allFiles = fs.existsSync(componentDir) ? fs.readdirSync(componentDir) : [];
  const declarationFiles = allFiles.filter((file) => /\.handoff\.(tsx|ts|jsx|js|cjs)$/.test(file)).sort((a, b) => a.localeCompare(b));

  if (!declarationFiles.length) return undefined;

  for (const ext of DECLARATION_EXTENSIONS) {
    const extMatch = declarationFiles.find((file) => file.endsWith(`.handoff.${ext}`));
    if (extMatch) return extMatch;
  }

  return declarationFiles[0];
};

export const resolveComponentDeclaration = (componentDir: string, componentBaseName: string): DeclarationResolution | null => {
  const declarationMatch = findPreferredDeclaration(componentDir, componentBaseName);
  return declarationMatch ? { fileName: declarationMatch } : null;
};

const evaluateDeclaration = (filePath: string, handoffModulePath: string): any => {
  const directory = path.dirname(filePath);
  const skipped = implementationToSkip(filePath);
  const buildResult = esbuild.buildSync({
    entryPoints: [filePath],
    bundle: true,
    write: false,
    // External file paths are written relative to `outdir`, so `require` below can match them.
    outdir: directory,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    logLevel: 'silent',
    jsx: 'automatic',
    // esbuild matches an external file path against the resolved import, so every specifier that
    // reaches the file stays out of the bundle, and so do the modules only that file imports.
    external: [...RUNTIME_PACKAGES, 'handoff-app', ...(skipped ? [skipped] : [])],
    loader: STYLE_IMPORT_LOADERS,
  });

  const code = buildResult.outputFiles?.[0]?.text;
  if (!code) {
    throw new Error(`Unable to compile declaration file "${filePath}"`);
  }

  const mod: any = { exports: {} };
  const localRequire = createRequire(filePath);
  const handoffRequire = createRequire(path.resolve(handoffModulePath, 'package.json'));
  const skippedKey = skipped && normalizePathForCompare(skipped);
  const runtimeRequire = (id: string) => {
    if (skippedKey && id.startsWith('.') && normalizePathForCompare(path.resolve(directory, id)) === skippedKey) {
      return createImplementationPlaceholder();
    }
    try {
      return localRequire(id);
    } catch {
      return handoffRequire(id);
    }
  };
  const evaluator = new Function('require', 'module', 'exports', '__filename', '__dirname', code);
  evaluator(runtimeRequire, mod, mod.exports, filePath, directory);
  return mod.exports;
};

const loadDeclarationFile = evaluateDeclaration;

const discoverCsfPreviews = (component: ComponentListObject, handoff: HandoffContext): Record<string, any> | undefined => {
  if (component.sourceFormat !== 'csf' || !component.entries?.template) {
    return component.previews;
  }

  try {
    const loaded = buildAndEvaluateModuleSync(component.entries.template, handoff);
    // esbuild emits its export map alphabetically, so story order comes from the source text.
    const discoveredPreviews = orderPreviews(
      createCsfStoryPreviews(loaded.exports as Record<string, any>),
      readExportOrder(component.entries.template)
    );

    if (Object.keys(discoveredPreviews).length === 0) {
      Logger.warn(`No named stories found in CSF file for "${component.id}": ${component.entries.template}`);
      return component.previews;
    }

    return discoveredPreviews;
  } catch (error) {
    Logger.warn(
      `Failed to discover CSF stories for "${component.id}" from "${component.entries.template}". Falling back to declared previews.`
    );
    Logger.debug('CSF discovery error', error);
    return component.previews;
  }
};

/**
 * Expands catalog.include into item directories and removes duplicate paths.
 */
export const getCatalogItemDirectories = (config: ResolvedConfig, workingPath: string): string[] => {
  const registered = [...(config.catalog?.include ?? [])];

  const seen = new Set<string>();
  const directories: string[] = [];

  for (const included of registered) {
    for (const directory of getComponentsForPath(path.resolve(workingPath, included))) {
      const key = normalizePathForCompare(directory);
      if (seen.has(key)) continue;
      seen.add(key);
      directories.push(directory);
    }
  }

  return directories;
};

/**
 * Records the React component a CSF file documents, so it is watched, documented, and published.
 * `csf-render` reads `meta.component` as a value; only the source text says which file it came
 * from. A component outside the item directory is left unrecorded, because publish rejects a
 * source path that escapes the entity directory.
 */
const resolveCsfComponentSource = (component: ComponentListObject): void => {
  if (component.sourceFormat !== 'csf') return;

  const storyPath = component.entries?.story;
  if (!storyPath || component.entries?.component) return;

  const resolved = resolvePropertySource(storyPath, 'component');
  if (!resolved) return;

  if (!isInsideDirectory(resolved.file, component.path)) {
    Logger.warn(
      `Catalog item "${component.id}" documents a component at "${resolved.file}", outside "${component.path}". ` +
        `Previews still build, but that file is not published. Move it into the item directory to publish it.`
    );
    return;
  }

  component.entries.component = resolved.file;
};

type SkippedDeclaration = { entityId: string; declarationPath: string; error: unknown };

/** Logs each distinct error once with the declarations it affects, because one broken import can fail many. */
const logSkippedDeclarations = (skipped: SkippedDeclaration[], workingPath: string): void => {
  const groups = new Map<string, SkippedDeclaration[]>();
  for (const declaration of skipped) {
    for (const { location, text } of describeBuildError(declaration.error, workingPath)) {
      const key = `${location ?? path.relative(workingPath, declaration.declarationPath)}\n${text}`;
      groups.set(key, [...(groups.get(key) ?? []), declaration]);
    }
  }
  for (const [key, declarations] of groups) {
    Logger.warn(`${key}\nSkipped ${formatNames(declarations.map(({ entityId }) => entityId))}`);
    Logger.debug('Declaration error', declarations[0].error);
  }
};

/**
 * Initializes the runtime configuration by resolving component entries,
 * SCSS/JS paths, and transformer options from the handoff config.
 *
 * @param handoff - Object with config and workingPath.
 * @returns A tuple of [RuntimeConfig, configFilePaths, configFileIndex].
 */
export const initRuntimeConfig = (
  handoff: HandoffContext
): [runtimeConfig: RuntimeConfig, configs: string[], configFileIndex: Map<string, ConfigFileEntry>] => {
  const configFiles: string[] = [];
  const configFileIndex = new Map<string, ConfigFileEntry>();
  const result: RuntimeConfig = {
    options: {},
    entries: {
      scss: undefined,
      js: undefined,
    },
    entities: {
      components: {},
      patterns: {},
      pages: {},
    },
    duplicateCatalogIds: [],
    invalidDeclarations: [],
  };

  // The id addresses artifacts, transfer routes and docs URLs, so it has to resolve to one item.
  // Components and patterns share one namespace, so one map covers both lanes.
  const declaredIds = new Map<string, string>();
  const skippedDeclarations: SkippedDeclaration[] = [];

  if (!!handoff.config.entries?.scss) {
    result.entries.scss = path.resolve(handoff.workingPath, handoff.config.entries?.scss);
  }
  if (!!handoff.config.entries?.js) {
    result.entries.js = path.resolve(handoff.workingPath, handoff.config.entries?.js);
  }

  // A directory's lane depends on what its declaration holds, not on which config key registered
  // it, so the declaration is loaded before the lane is chosen.
  for (const itemPath of getCatalogItemDirectories(handoff.config, handoff.workingPath)) {
    const itemBaseName = path.basename(itemPath);
    const declaration = resolveComponentDeclaration(itemPath, itemBaseName);

    if (!declaration) {
      const declarationFiles = getDeclarationFiles(itemBaseName);
      Logger.warn(
        `${path.relative(handoff.workingPath, itemPath)} has no declaration. Add ${declarationFiles[1]} (see UPGRADE.md#catalog-items).`
      );
      continue;
    }

    const declarationPath = path.resolve(itemPath, declaration.fileName);
    const indexKey = normalizePathForCompare(declarationPath);
    configFiles.push(declarationPath);

    // A declaration can be mid-edit under `start`, so every failure is a warning and the file is
    // retried on the next save. The index records it with an unknown kind, so a watcher does not
    // guess the wrong lane.
    const skip = (error: unknown): void => {
      configFileIndex.set(indexKey, { kind: 'unknown', entityId: itemBaseName });
      result.invalidDeclarations.push({ entityId: itemBaseName, path: declarationPath, message: error instanceof Error ? error.message : String(error) });
      skippedDeclarations.push({ entityId: itemBaseName, declarationPath, error });
    };

    let classified: CatalogNormalizeResult;

    try {
      const moduleExports = loadDeclarationFile(declarationPath, handoff.modulePath);
      classified = normalizeCatalogItem(moduleExports, {
        declarationPath,
        fallbackId: itemBaseName,
        warn: (message) => Logger.warn(message),
      });
    } catch (err) {
      skip(err);
      continue;
    }

    const takenBy = declaredIds.get(classified.item.id);

    if (takenBy) {
      Logger.warn(
        `Catalog id "${classified.item.id}" is already declared by ${path.relative(handoff.workingPath, takenBy)}. ` +
          `Skipped ${path.relative(handoff.workingPath, declarationPath)}. Give each catalog item a unique id.`
      );
      result.duplicateCatalogIds.push({ id: classified.item.id, kept: takenBy, skipped: declarationPath });
      // An unknown kind makes the watcher skip a rebuild. Any other kind rebuilds the item that owns the id.
      configFileIndex.set(indexKey, { kind: 'unknown', entityId: classified.item.id });
      continue;
    }

    declaredIds.set(classified.item.id, declarationPath);

    if (classified.kind === 'pattern') {
      const pattern = classified.item;

      configFileIndex.set(indexKey, { kind: 'pattern', entityId: pattern.id });
      result.entities.patterns[pattern.id] = pattern;
      continue;
    }

    const component = classified.item;

    // Initialize options with safe defaults
    component.options ||= {
      transformer: { defaults: {}, replace: {} },
    };
    component.options.transformer ||= { defaults: {}, replace: {} };

    const transformer = component.options.transformer;
    transformer.cssRootClass ??= null;
    transformer.tokenNameSegments ??= null;

    // Normalize keys and values to lowercase
    transformer.defaults = toLowerCaseKeysAndValues({
      ...transformer.defaults,
    });

    transformer.replace = toLowerCaseKeysAndValues({
      ...transformer.replace,
    });

    // Save transformer config
    result.options[component.id] = transformer;

    // Discover CSF stories early so compositions can resolve stories like normal previews.
    component.previews = discoverCsfPreviews(component, handoff);
    resolveCsfComponentSource(component);

    // Save full component entry
    result.entities.components[component.id] = component;
    configFileIndex.set(indexKey, { kind: 'component', entityId: component.id });
  }
  logSkippedDeclarations(skippedDeclarations, handoff.workingPath);

  // -------------------------------------------------------------------------
  // Discover markdown pages
  // -------------------------------------------------------------------------
  // Working pages under `<workingPath>/pages/` are first-class registry entities (publish/checkout).
  // The root `index.md` uses the stable id `index` but is served at `/`; nested index files remain
  // excluded because section indexes are owned by dedicated routes. Package defaults are not entities.
  const pagesRoot = path.resolve(handoff.workingPath, 'pages');
  for (const segments of collectPageSlugSegments(pagesRoot, { includeRootIndex: true })) {
    const slug = segments.join('/');
    const sourcePath = path.resolve(pagesRoot, `${slug}.md`);
    try {
      const { data: frontmatter } = parseMarkdown(fs.readFileSync(sourcePath, 'utf-8'));
      const routePath = slug === HOME_PAGE_ID ? HOME_PAGE_PATH : `/${slug}`;
      const page = normalizePageDeclaration(frontmatter, { id: slug, routePath, sourcePath });
      result.entities.pages[page.id] = page;
    } catch (err) {
      Logger.warn(`Page skipped (unreadable or invalid frontmatter): ${sourcePath}`);
      Logger.debug(`Page parse detail:`, err);
    }
  }

  // -------------------------------------------------------------------------
  // Inject synthetic previews from patterns onto components
  // -------------------------------------------------------------------------
  injectPatternPreviews(result);

  return [result, Array.from(configFiles), configFileIndex];
};

/**
 * True when `searchPath` is itself a single component directory: it holds a declaration file named
 * with a .handoff.ts, .handoff.js, or .handoff.cjs suffix. This is what
 * separates a declared component from a collection directory.
 */
export const isComponentDirectory = (searchPath: string): boolean => !!resolveComponentDeclaration(searchPath, path.basename(searchPath));

/**
 * Returns the component directories for a given path. If `searchPath` is itself a component
 * directory it's returned as-is; otherwise each subdirectory is treated as a potential component.
 *
 * @param searchPath - The absolute path to check for components.
 * @returns Paths to the component directories.
 */
export const getComponentsForPath = (searchPath: string): string[] => {
  if (isComponentDirectory(searchPath)) {
    return [searchPath];
  }

  if (!fs.existsSync(searchPath)) {
    return [searchPath];
  }

  // Otherwise, treat each subdirectory as a potential component
  const subdirectories = fs
    .readdirSync(searchPath, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

  if (subdirectories.length > 0) {
    // Return full paths to each subdirectory as potential component directories
    return subdirectories.map((subdir) => path.join(searchPath, subdir));
  }

  // Fallback: no config file and no subdirectories, return the path anyway
  // (will fail gracefully with "missing config" warning later)
  return [searchPath];
};

/**
 * After both components and patterns are loaded, this function iterates all
 * pattern component refs and auto-registers synthetic preview entries on the
 * referenced components whenever custom args are specified.
 *
 * This ensures the component build renders every preview needed by patterns
 * so that pattern composition is purely file I/O (no rendering).
 *
 * A ref that does not resolve records its reason in `unresolvedReason`. Nothing is logged here.
 * Discovery runs for every command, and only the pattern build knows whether a ref is skipped or
 * composed from a fallback. `buildPattern` reports it.
 */
const injectPatternPreviews = (result: RuntimeConfig): void => {
  const patterns = result.entities.patterns;
  const components = result.entities.components;

  for (const [patternId, pattern] of Object.entries(patterns)) {
    for (let i = 0; i < pattern.components.length; i++) {
      const ref = pattern.components[i];
      const component = components[ref.id];

      if (!component) {
        ref.resolved = false;
        ref.unresolvedReason = `component "${ref.id}" is not declared`;
        continue;
      }

      // Case 1: only preview, no args -> use the existing preview as-is
      if (ref.preview && !ref.args) {
        if (component.previews?.[ref.preview]) {
          ref.resolved = true;
        } else {
          ref.resolved = false;
          ref.unresolvedReason = `preview "${ref.preview}" of component "${ref.id}" is not declared`;
        }
        ref.resolvedPreview = ref.preview;
        continue;
      }

      // Case 2: no preview AND no args -> use the component's first existing preview (never assume "default")
      if (!ref.preview && !ref.args) {
        const previewKeys = Object.keys(component.previews || {});
        const firstPreview = previewKeys[0];
        if (firstPreview) {
          ref.resolvedPreview = firstPreview;
          ref.resolved = true;
        } else {
          ref.resolved = false;
          ref.unresolvedReason = `component "${ref.id}" has no previews, and the ref names no "preview" or "args"`;
        }
        continue;
      }

      // Case 3: args present (with or without preview base) -> create synthetic preview
      let resolvedValues: Record<string, any> = {};
      const basePreview = ref.preview ? component.previews?.[ref.preview] : undefined;

      if (ref.preview) {
        if (basePreview) {
          resolvedValues = { ...basePreview.values };
        } else {
          ref.resolved = false;
          ref.unresolvedReason = `preview "${ref.preview}" of component "${ref.id}" is not declared, so only "args" were used`;
        }
      }

      resolvedValues = { ...resolvedValues, ...ref.args };

      const syntheticKey = `__pattern_${patternId}_${i}`;

      component.internalPatternPreviews = component.internalPatternPreviews || {};
      component.internalPatternPreviews[syntheticKey] = {
        title: syntheticKey,
        values: resolvedValues,
        url: '',
        sourcePreview: ref.preview,
        // The ref overrides arguments, not how the preview renders, so a base `render` still applies.
        ...(basePreview?.render ? { render: basePreview.render } : {}),
      };

      ref.resolvedPreview = syntheticKey;
      if (ref.resolved === undefined) {
        ref.resolved = true;
      }
    }
  }
};

/**
 * Recursively converts all keys and string values in an object to lowercase.
 */
export const toLowerCaseKeysAndValues = (obj: Record<string, any>): Record<string, any> => {
  const loweredObj: Record<string, any> = {};
  for (const key in obj) {
    const lowerKey = key.toLowerCase();
    const value = obj[key];

    if (typeof value === 'string') {
      loweredObj[lowerKey] = value.toLowerCase();
    } else if (typeof value === 'object' && value !== null) {
      loweredObj[lowerKey] = toLowerCaseKeysAndValues(value);
    } else {
      loweredObj[lowerKey] = value; // For non-string values
    }
  }
  return loweredObj;
};
