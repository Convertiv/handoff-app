import chokidar from 'chokidar';
import fs from 'fs-extra';
import path from 'path';
import Handoff from '..';
import { getComponentSourcesPath, getGlobalEntryDirectories } from '../cache';
import { buildPatterns } from '../pipeline/patterns';
import processComponents, { ComponentSegment, formatBuiltComponent } from '../transformers/preview/component/builder';
import { buildMainCss } from '../transformers/preview/component/css';
import { buildMainJS } from '../transformers/preview/component/javascript';
import type { ComponentListObject } from '../transformers/preview/types';
import { type ComponentBuildFailure, logComponentFailures } from '../transformers/utils/build-errors';
import { formatCount, formatDurationMs, formatNames } from '../utils/duration';
import { Logger } from '../utils/logger';
import { isPathInside, normalizePathForCompare } from '../utils/path';
import { persistClientConfig } from './client-config';
import { type FinalizeContext, getStrategy, runAllFinalizers } from './config-diff';
import { syncPublicFiles } from './paths';
import {
  getComponentSourceReaders,
  getRuntimeComponentsPathsToWatch,
  mapEntryTypeToSegment,
  resolveEntryOwner,
  RuntimeComponentEntryType,
} from './watchers/component';
import { scheduleHandler, WatcherState } from './watchers/utils';

export { getRuntimeComponentsPathsToWatch, mapEntryTypeToSegment } from './watchers/component';
export type { WatcherState } from './watchers/utils';

/**
 * Watches the working public directory for changes and updates the app.
 */
export const watchPublicDirectory = (handoff: Handoff, wss: (msg: string) => void, state: WatcherState, chokidarConfig: chokidar.WatchOptions) => {
  // Component builds write here. They already log their result.
  const generatedDirectory = path.resolve(handoff.workingPath, 'public', 'api');
  let hasUserChange = false;
  if (fs.existsSync(path.resolve(handoff.workingPath, 'public'))) {
    chokidar.watch(path.resolve(handoff.workingPath, 'public'), chokidarConfig).on('all', async (event, file) => {
      switch (event) {
        case 'add':
        case 'change':
        case 'unlink':
          hasUserChange ||= !isPathInside(file, generatedDirectory);
          await scheduleHandler(state, 'publicDirectory', async () => {
            try {
              const isUserChange = hasUserChange;
              hasUserChange = false;
              await syncPublicFiles(handoff);
              if (isUserChange) Logger.success('Public files updated');
              wss(JSON.stringify({ type: 'reload' }));
            } catch (e) {
              Logger.error('Could not update the public files', e);
            }
          });
          break;
      }
    });
  }
};

/**
 * Watches the application source code for changes.
 */
export const watchAppSource = (handoff: Handoff, initializeProjectApp: (handoff: Handoff) => Promise<string>) => {
  chokidar
    .watch(path.resolve(handoff.modulePath, 'src', 'app'), {
      ignored: /(^|[\/\\])\../, // ignore dotfiles
      persistent: true,
      ignoreInitial: true,
    })
    .on('all', async (event, path) => {
      switch (event) {
        case 'add':
        case 'change':
        case 'unlink':
          try {
            await initializeProjectApp(handoff);
          } catch (e) {
            Logger.error('Could not update the app', e);
          }
          break;
      }
    });
};

const PAGE_EVENT_VERBS: Partial<Record<string, string>> = { add: 'added', change: 'changed', unlink: 'removed' };

/**
 * Watches the user's pages directory for changes.
 */
export const watchPages = (handoff: Handoff, chokidarConfig: chokidar.WatchOptions) => {
  if (fs.existsSync(path.resolve(handoff.workingPath, 'pages'))) {
    chokidar.watch(path.resolve(handoff.workingPath, 'pages'), chokidarConfig).on('all', (event, file) => {
      const verb = PAGE_EVENT_VERBS[event];
      if (verb) Logger.info(`${path.relative(handoff.workingPath, file)} ${verb}. Reload the browser.`);
    });
  }
};

/**
 * Watches global SCSS and JS entry points for changes.
 * Rebuilds the main bundles and all components when a global entry changes,
 * since per-component builds may depend on these shared entries.
 */
export const watchGlobalEntries = (handoff: Handoff, state: WatcherState, chokidarConfig: chokidar.WatchOptions) => {
  const scssEntry = handoff.runtimeConfig?.entries?.scss;
  const jsEntry = handoff.runtimeConfig?.entries?.js;

  const scssPathsToWatch: string[] = [];
  const jsPathsToWatch: string[] = [];

  if (scssEntry && fs.existsSync(scssEntry)) {
    const stat = fs.statSync(scssEntry);
    scssPathsToWatch.push(stat.isDirectory() ? scssEntry : path.dirname(scssEntry));
  }

  if (jsEntry && fs.existsSync(jsEntry)) {
    jsPathsToWatch.push(path.dirname(jsEntry));
  }

  const pathsToWatch = [...scssPathsToWatch, ...jsPathsToWatch];
  if (pathsToWatch.length === 0) return;

  // A global entry in the root of the working directory puts the whole workspace under this watcher.
  // Every component build writes to `public/api`, so without this a build would trigger the next one.
  const generatedDirectory = path.resolve(handoff.workingPath, 'public', 'api');
  const baseIgnored = chokidarConfig.ignored;
  const ignored = (file: string) =>
    (baseIgnored instanceof RegExp && baseIgnored.test(file)) ||
    file.split(path.sep).includes('node_modules') ||
    isPathInside(file, generatedDirectory);

  chokidar.watch(pathsToWatch, { ...chokidarConfig, ignored }).on('all', async (event, file) => {
    switch (event) {
      case 'add':
      case 'change':
      case 'unlink':
        await scheduleHandler(state, 'globalEntries', async () => {
          try {
            Logger.info(`${path.relative(handoff.workingPath, file)} changed`);

            const shouldRebuildMainCss = !!scssEntry && scssPathsToWatch.some((watchPath) => isPathInside(file, watchPath));
            const shouldRebuildMainJs = !!jsEntry && jsPathsToWatch.some((watchPath) => isPathInside(file, watchPath));

            if (shouldRebuildMainCss) {
              await buildMainCss(handoff);
            }

            if (shouldRebuildMainJs) {
              await buildMainJS(handoff);
            }

            await processComponents(handoff);
            await runAllFinalizers(handoff);
          } catch (e) {
            Logger.error('Rebuild failed', e);
          }
        });
        break;
    }
  });
};

/** e.g. "badge (5 previews) and 6 others". The others use the changed components. */
const describeRebuiltComponents = (
  handoff: Handoff,
  changedFiles: string[],
  builtIds: string[],
  summaries: Map<string, ComponentListObject>
): string => {
  const isChanged = (componentId: string): boolean => {
    const directory = handoff.runtimeConfig?.entities.components[componentId]?.path;
    return !!directory && changedFiles.some((file) => isPathInside(file, directory));
  };
  const changedIds = builtIds.filter(isChanged);
  const otherCount = builtIds.length - changedIds.length;
  if (changedIds.length === 0) return formatNames(builtIds);
  const summary = changedIds.length === 1 ? summaries.get(changedIds[0]) : undefined;
  const changed = summary ? formatBuiltComponent(summary) : formatNames(changedIds);
  return otherCount > 0 ? `${changed} and ${formatCount(otherCount, 'other')}` : changed;
};

const changedComponentFiles = new WeakMap<WatcherState, Set<string>>();

/**
 * Watches runtime components for changes: their entry files, and every other file their last build
 * read (`.handoff/.cache/component-sources.json`). An entry change rebuilds the segment that the entry
 * feeds. Any other change rebuilds every component that read the file, in full, because the watcher
 * cannot tell which segment read it. Changes that arrive during a build are rebuilt together after it,
 * so each component builds once.
 *
 * The watcher follows the record: every build that writes it, from any watcher, adds the files it read
 * for the first time, such as a new import. A file that no build reads any more stays watched, and its
 * changes are ignored.
 */
export const watchRuntimeComponents = (
  handoff: Handoff,
  state: WatcherState,
  runtimeComponentPathsToWatch: Map<string, RuntimeComponentEntryType>
) => {
  if (state.runtimeComponentsWatcher) {
    state.runtimeComponentsWatcher.close();
  }

  const sourcesFile = getComponentSourcesPath(handoff.workingPath);
  const sourcesFileKey = normalizePathForCompare(sourcesFile);
  const configFiles = new Set(handoff.getConfigFilePaths().map((configPath) => normalizePathForCompare(configPath)));
  const watcher = chokidar.watch([...runtimeComponentPathsToWatch.keys(), sourcesFile], { ignoreInitial: true });
  state.runtimeComponentsWatcher = watcher;

  const watchedSources = new Set<string>();
  const watchRecordedSources = () => {
    const added = Array.from(getComponentSourceReaders(handoff).values(), ({ file }) => file).filter((file) => !watchedSources.has(file));
    for (const file of added) watchedSources.add(file);
    if (added.length > 0) watcher.add(added);
  };
  watchRecordedSources();

  // Shared by every watcher of this state: a reload replaces the pending handler, and the new one
  // must still rebuild the files that the old one collected.
  const changedFiles = changedComponentFiles.get(state) ?? new Set<string>();
  changedComponentFiles.set(state, changedFiles);
  const rebuildChangedFiles = async () => {
    const files = Array.from(changedFiles);
    changedFiles.clear();
    if (files.length === 0) return;

    try {
      // A file in a global entry directory that is not an entry belongs to the global entries watcher,
      // which rebuilds every component.
      const globalDirectories = getGlobalEntryDirectories(handoff);
      const readers = getComponentSourceReaders(handoff);
      const segmentsById = new Map<string, Set<ComponentSegment>>();
      const fullBuildIds = new Set<string>();

      for (const file of files) {
        const owner = resolveEntryOwner(handoff, file);
        const segment = owner ? mapEntryTypeToSegment(owner.entryType) : undefined;
        if (owner && segment) {
          segmentsById.set(owner.componentId, (segmentsById.get(owner.componentId) ?? new Set()).add(segment));
        } else if (owner) {
          fullBuildIds.add(owner.componentId);
        } else if (globalDirectories.some((directory) => isPathInside(file, directory))) {
          continue;
        }
        for (const componentId of readers.get(normalizePathForCompare(file))?.componentIds ?? []) {
          if (componentId !== owner?.componentId) fullBuildIds.add(componentId);
        }
      }

      const failures: ComponentBuildFailure[] = [];
      const summaries = new Map<string, ComponentListObject>();
      // One component that fails to build must not keep the others stale.
      const build = async (componentId: string, segment?: ComponentSegment) => {
        try {
          const [summary] = await processComponents(handoff, componentId, segment, { failures });
          if (summary) summaries.set(componentId, summary);
        } catch (e) {
          failures.push({ componentId, step: 'Build', error: e });
        }
      };
      const startedAtMs = Date.now();
      for (const componentId of fullBuildIds) {
        segmentsById.delete(componentId);
        await build(componentId);
      }
      for (const [componentId, segments] of segmentsById) {
        for (const segment of segments) await build(componentId, segment);
      }

      const rebuiltIds = [...fullBuildIds, ...segmentsById.keys()];
      if (rebuiltIds.length === 0) return;
      logComponentFailures(failures, handoff.workingPath);
      const failedIds = new Set(failures.map(({ componentId }) => componentId));
      const builtIds = rebuiltIds.filter((componentId) => !failedIds.has(componentId));
      if (builtIds.length > 0) {
        const subject = describeRebuiltComponents(handoff, files, builtIds, summaries);
        Logger.success(`Built ${subject} in ${formatDurationMs(Date.now() - startedAtMs)}`);
      }
      const previewsUnchanged =
        fullBuildIds.size === 0 &&
        Array.from(segmentsById.values()).every((segments) =>
          Array.from(segments).every((segment) => segment === ComponentSegment.JavaScript || segment === ComponentSegment.Style)
        );
      await runAllFinalizers(handoff, previewsUnchanged ? { skipPatternFinalizer: true } : { patternRebuildComponentIds: rebuiltIds });
    } catch (e) {
      Logger.error('Rebuild failed', e);
    }
  };

  watcher.on('all', async (event, file) => {
    if (event !== 'add' && event !== 'change' && event !== 'unlink') return;
    const normalizedFile = normalizePathForCompare(file);
    if (normalizedFile === sourcesFileKey) {
      if (event !== 'unlink' && state.runtimeComponentsWatcher === watcher) watchRecordedSources();
      return;
    }
    if (configFiles.has(normalizedFile)) return;

    changedFiles.add(file);
    await scheduleHandler(state, 'runtimeComponents', rebuildChangedFiles);
  });
};

const rebuildPatternComponentPreviews = async (handoff: Handoff, patternId: string) => {
  const pattern = handoff.runtimeConfig?.entities.patterns[patternId];
  if (!pattern?.components?.length) return;

  for (const ref of pattern.components) {
    await processComponents(handoff, ref.id, ComponentSegment.Previews);
  }
};

/**
 * Watches the runtime configuration for changes.
 *
 * Uses the generic {@link ConfigDiffStrategy} registry so that each entity
 * kind (patterns today, potentially themes / slots later) supplies its own
 * snapshot → diff → selective-rebuild logic without the watcher needing to
 * know the details.
 */
export const watchRuntimeConfiguration = (handoff: Handoff, state: WatcherState) => {
  if (state.runtimeConfigurationWatcher) {
    state.runtimeConfigurationWatcher.close();
  }

  if (handoff.getConfigFilePaths().length > 0) {
    state.runtimeConfigurationWatcher = chokidar.watch(handoff.getConfigFilePaths(), { ignoreInitial: true });
    state.runtimeConfigurationWatcher.on('all', async (event, file) => {
      const normalizedFile = normalizePathForCompare(file);
      switch (event) {
        case 'add':
        case 'change':
        case 'unlink':
          await scheduleHandler(state, `runtimeConfig:${normalizedFile}`, async () => {
            try {
              const changedFile = file;

              // Look up the entity this config file belongs to BEFORE reload.
              const entryBefore = handoff.getConfigFileEntry(changedFile);
              const strategy = entryBefore ? getStrategy(entryBefore.kind) : undefined;
              const handle =
                entryBefore && strategy ? strategy.capture(handoff, entryBefore.entityId) : undefined;

              const patternIdsBefore = Object.keys(handoff.runtimeConfig?.entities.patterns ?? {});

              // Checked before the reload, which can change the main config path.
              const wasMainConfig = handoff.isMainConfigFile(changedFile);

              let reloadFailed = false;
              try {
                handoff.reload();
                await persistClientConfig(handoff);
              } catch (e) {
                // A failed reload leaves the last config that loaded on the instance, so the
                // re-arm below still names the file that just broke. Without it the file drops
                // out of the watch set - chokidar stops tracking a watched file once it is
                // deleted - and a later valid save is never seen.
                reloadFailed = true;
                Logger.error(`Could not reload ${path.relative(handoff.workingPath, changedFile)}`, e);
              }

              watchRuntimeComponents(handoff, state, getRuntimeComponentsPathsToWatch(handoff));
              watchRuntimeConfiguration(handoff, state);

              if (reloadFailed) {
                return;
              }

              const entryAfter = handoff.getConfigFileEntry(changedFile);

              const kindChanged = !!entryBefore && !!entryAfter && entryBefore.kind !== entryAfter.kind;

              let finalizeContext: FinalizeContext | undefined;

              if (wasMainConfig || handoff.isMainConfigFile(changedFile)) {
                Logger.info(`${path.relative(handoff.workingPath, changedFile)} changed`);
                await state.refreshScreens?.();
                const builtIds = new Set<string>();
                await processComponents(handoff, undefined, undefined, { builtIds });
                // Pattern output depends only on component output and the pattern declarations.
                const patternIdsAfter = Object.keys(handoff.runtimeConfig?.entities.patterns ?? {});
                const patternSetChanged =
                  patternIdsBefore.length !== patternIdsAfter.length || patternIdsAfter.some((id) => !patternIdsBefore.includes(id));
                if (builtIds.size === 0 && !patternSetChanged) finalizeContext = { skipPatternFinalizer: true };
              } else if (kindChanged) {
                // The declaration switched between an implementation and a composition. A targeted
                // rebuild would leave the previous lane's summary entry and artifacts behind, so
                // rebuild everything and let the finalizers re-sync.
                await processComponents(handoff);
              } else if (entryAfter?.kind === 'unknown') {
                // The file did not parse. It stays watched, so the next valid save rebuilds it.
                // Guessing a lane here would rebuild the wrong entity.
                Logger.debug(`Not rebuilt, the declaration did not load: ${changedFile}`);
              } else if (handle) {
                await handle.apply(handoff, entryAfter?.entityId);
              } else if (entryAfter?.kind === 'pattern') {
                await rebuildPatternComponentPreviews(handoff, entryAfter.entityId);
              } else {
                const effectiveId = entryAfter?.entityId ?? path.basename(path.dirname(changedFile));
                await processComponents(handoff, effectiveId);
              }

              await runAllFinalizers(handoff, finalizeContext);
            } catch (e) {
              Logger.error('Rebuild failed', e);
            }
          });
          break;
      }
    });
  }
};

/**
 * Shared factory for watching a parent directory for newly created entity
 * subdirectories (components or patterns). Handles the common scaffolding so
 * that callers only describe what differs for their entity kind:
 *
 *  - which config-entry paths to watch
 *  - how to read the current known ids after a reload
 *  - which WatcherState slot to use
 *  - a log label for the entity kind
 *  - the rebuild work to run once the runtime config is fresh
 */
const watchEntityDirectories = (handoff: Handoff, state: WatcherState, chokidarConfig: chokidar.WatchOptions, options: {
  /** Config paths to watch, e.g. handoff.config.catalog?.include */
  getConfigPaths: (handoff: Handoff) => string[];
  /** Current known entity ids from runtime config, called again after reload to refresh the set */
  getKnownIds: (handoff: Handoff) => string[];
  /** Read the active FSWatcher from state */
  getWatcher: (state: WatcherState) => chokidar.FSWatcher | null;
  /** Write the active FSWatcher back into state */
  setWatcher: (state: WatcherState, watcher: chokidar.FSWatcher) => void;
  /** Prefix for the scheduleHandler key, e.g. 'newComponent' or 'newPattern' */
  scheduleKeyPrefix: string;
  /** Human-readable label used in log messages, e.g. 'component' or 'pattern' */
  entityLabel: string;
  /**
   * Entity-specific rebuild work, called after reload + persistClientConfig +
   * watcher re-registration. Receives the handoff instance (with fresh runtime
   * config), the triggering directory name, and actual entity ids discovered
   * after reload.
   */
  onDetected: (handoff: Handoff, context: { dirName: string; addedIds: string[] }) => Promise<void>;
}) => {
  const { getConfigPaths, getKnownIds, getWatcher, setWatcher, scheduleKeyPrefix, entityLabel, onDetected } = options;

  const existingWatcher = getWatcher(state);
  if (existingWatcher) {
    existingWatcher.close();
  }

  const configPaths = getConfigPaths(handoff);
  if (configPaths.length === 0) return;

  const dirsToWatch: string[] = [];
  const seenDirs = new Set<string>();
  for (const configPath of configPaths) {
    const resolved = path.resolve(handoff.workingPath, configPath);
    const key = normalizePathForCompare(resolved);
    if (seenDirs.has(key)) continue;
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      seenDirs.add(key);
      dirsToWatch.push(resolved);
    }
  }

  if (dirsToWatch.length === 0) return;

  // Snapshot known ids at watch startup so we only react to genuinely new
  // entities, not to file changes inside already-known directories.
  const knownIds = new Set(getKnownIds(handoff));

  const watcher = chokidar.watch(dirsToWatch, {
    ...chokidarConfig,
    depth: 1,
  });
  setWatcher(state, watcher);

  watcher.on('add', async (file) => {
    const basename = path.basename(file);
    const dirName = path.basename(path.dirname(file));

    const isConfigFile = /\.handoff\.(ts|js|cjs)$/.test(basename);
    const isNewEntity = isConfigFile && !knownIds.has(dirName);

    if (!isNewEntity) return;

    await scheduleHandler(state, `${scheduleKeyPrefix}:${dirName}`, async () => {
      try {
        Logger.info(`New ${entityLabel}: ${dirName}`);

        // Snapshot ids before reload so we can tell whether the new entity
        // was successfully registered afterwards.
        const idsBefore = new Set(getKnownIds(handoff));

        handoff.reload();

        // Refresh from the post-reload runtime config so any ids that were
        // discovered alongside the new entity are also marked as known.
        const idsAfter = getKnownIds(handoff);
        const addedIds = idsAfter.filter((id) => !idsBefore.has(id));
        for (const id of idsAfter) {
          knownIds.add(id);
        }

        await persistClientConfig(handoff);

        // Re-register file watchers so the new config file and any runtime
        // files it introduces are covered going forward. This must happen even
        // when the file failed to parse so that watchRuntimeConfiguration can
        // trigger a retry the moment the file is saved with valid content.
        watchRuntimeComponents(handoff, state, getRuntimeComponentsPathsToWatch(handoff));
        watchRuntimeConfiguration(handoff, state);

        // If no new ids appeared after reload the file was empty or invalid.
        // Skip the build — watchRuntimeConfiguration will fire when it is saved.
        if (addedIds.length === 0) {
          return;
        }

        await onDetected(handoff, { dirName, addedIds });
      } catch (e) {
        Logger.error(`Could not add ${entityLabel} "${dirName}"`, e);
      }
    });
  });
};

/**
 * Watches `catalog.include` directories for a new item. A single watcher covers implementations
 * and compositions; the declaration determines which pipeline builds the item.
 *
 * The rebuild differs by kind, and the dependency arrow is reversed between them. A new item with
 * an implementation builds itself, then the compositions that reference it. A new composition
 * rebuilds the preview segment of the items it references, so the synthetic `__pattern_*` HTML
 * exists, and only then composes itself.
 */
export const watchCatalogDirectories = (handoff: Handoff, state: WatcherState, chokidarConfig: chokidar.WatchOptions) => {
  watchEntityDirectories(handoff, state, chokidarConfig, {
    getConfigPaths: (h) => [...(h.config.catalog?.include ?? [])],
    getKnownIds: (h) => [
      ...Object.keys(h.runtimeConfig?.entities.components ?? {}),
      ...Object.keys(h.runtimeConfig?.entities.patterns ?? {}),
    ],
    getWatcher: (s) => s.catalogDirectoriesWatcher,
    setWatcher: (s, w) => {
      s.catalogDirectoriesWatcher = w;
    },
    scheduleKeyPrefix: 'newCatalogItem',
    entityLabel: 'catalog item',
    onDetected: async (handoff, { addedIds }) => {
      const addedComponentIds = addedIds.filter((id) => !!handoff.runtimeConfig?.entities.components[id]);
      const addedPatternIds = addedIds.filter((id) => !!handoff.runtimeConfig?.entities.patterns[id]);

      for (const componentId of addedComponentIds) {
        await processComponents(handoff, componentId);
        await runAllFinalizers(handoff, { patternRebuildComponentIds: [componentId] });
      }

      for (const patternId of addedPatternIds) {
        await rebuildPatternComponentPreviews(handoff, patternId);
      }

      if (addedPatternIds.length > 0) {
        await buildPatterns(handoff, { onlyPatternIds: new Set(addedPatternIds) });
      }
    },
  });
};
