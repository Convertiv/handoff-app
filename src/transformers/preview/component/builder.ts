import chalk from 'chalk';
import fs from 'fs-extra';
import { Types as CoreTypes } from 'handoff-core';
import cloneDeep from 'lodash/cloneDeep';
import path from 'path';
import { buildComponentDetailUrl } from '../../../artifacts/url';
import type { RendererKind, SourceFormat } from '../../../catalog/renderers';
import {
  BuildCache,
  BuildInputs,
  BuiltComponentSources,
  checkOutputExists,
  collectBuildInputFiles,
  collectComponentSources,
  computeBuildInputStates,
  computeComponentFileStates,
  computeGlobalDepsState,
  createBuildInputs,
  createEmptyCache,
  hasComponentChanged,
  haveGlobalDepsChanged,
  loadBuildCache,
  pruneRemovedComponents,
  readComponentSources,
  recordComponentSources,
  saveBuildCache,
  updateComponentCacheEntry,
} from '../../../cache';
import { DEFAULT_BUILD_CONCURRENCY } from '../../../config/defaults';
import Handoff from '../../../index';
import { formatCount, formatDurationMs } from '../../../utils/duration';
import { Logger } from '../../../utils/logger';
import { runPool } from '../../../utils/pool';
import { type ComponentBuildFailure, logComponentFailures, recordBuildError } from '../../utils/build-errors';
import { ensureIds } from '../../utils/schema';
import { ComponentListObject, ComponentType, OptionalPreviewRender, TransformComponentTokensResult } from '../types';
import { getComponentOutputPath, readComponentApi, readComponentMetadataApi, writeComponentApi } from './api';
import { removeComponentApi, syncComponentArtifacts } from './artifacts';
import { getDocumentedPreviews } from './previews';
import { removeComponentFromSummaryApi, updateComponentSummaryApi } from './summary';
import buildComponentCss, { SHARED_COMPONENT_CSS_FILE } from './css';
import buildPreviews from './html';
import buildComponentJs from './javascript';

/**
 * Whether components of a renderer can build at the same time. Angular and Vue run the workspace's own
 * compiler plugins, which are not known to be safe when several builds overlap.
 */
const BUILDS_IN_PARALLEL: Record<RendererKind, boolean> = {
  react: true,
  handlebars: true,
  angular: false,
  vue: false,
};

const defaultComponent: TransformComponentTokensResult = {
  id: '',
  title: 'Untitled',
  figma: '',
  image: '',
  description: 'No description provided',
  preview: 'No preview available',
  type: ComponentType.Element,
  group: 'default',
  should_do: [],
  should_not_do: [],
  categories: [],
  tags: [],
  previews: {},
  properties: {},
  code: '',
  html: '',
  format: 'html',
  js: null,
  css: null,
  sass: null,
};

/**
 * Types of component segments that can be updated
 */
export enum ComponentSegment {
  JavaScript = 'javascript',
  Style = 'style',
  Previews = 'previews',
  Validation = 'validation',
}

type ComponentBuildPlan = {
  js: boolean;
  css: boolean;
  previews: boolean;
  validationMode: boolean;
};

/**
 * A source format reads its previews out of the source file. A placeholder there is a preview
 * nothing can render: the docs would offer a "Default" entry with no artifact. Only a renderer
 * that renders whatever previews it is given needs the placeholder.
 */
const ownsItsPreviews = (data: { sourceFormat?: SourceFormat } | undefined): boolean => !!data?.sourceFormat;

const ensureDefaultPreview = (data: TransformComponentTokensResult): void => {
  if (!data) return;
  if (ownsItsPreviews(data)) return;
  if (!data.previews || Object.keys(data.previews).length === 0) {
    data.previews = {
      default: {
        title: 'Default',
        values: {},
        url: '',
      },
    };
  }
};

const getBuildPreviews = (data: TransformComponentTokensResult): { [key: string]: OptionalPreviewRender } => {
  return {
    ...(data?.previews || {}),
    ...(data?.internalPatternPreviews || {}),
  };
};

type ComponentBuildOutcome = {
  summary: ComponentListObject;
  failed: boolean;
  errors: BuildInputs['errors'];
  elapsedMs: number;
  sources?: BuiltComponentSources;
  sharedStyles?: string;
};

const isFullViteComponentBuild = (plan: ComponentBuildPlan): boolean => plan.js && plan.css && plan.previews;

/** e.g. `✓ badge 2.24s (styles, 3 previews; source changed)`. */
const buildFinishMessage = (data: TransformComponentTokensResult, plan: ComponentBuildPlan, elapsedMs: number, reason?: string): string => {
  const previewCount = Object.keys(data.previews ?? {}).length;
  const parts = [
    plan.js && data.js ? 'script' : '',
    plan.css && data.css ? 'styles' : '',
    plan.previews && previewCount > 0 ? formatCount(previewCount, 'preview') : '',
  ].filter(Boolean);
  const details = [parts.join(', '), reason].filter(Boolean).join('; ');
  return `Built ${data.id} in ${formatDurationMs(elapsedMs)}${details ? ` (${details})` : ''}`;
};

/** e.g. "5 previews". Empty when there are none. */
const formatPreviewCount = (previews: object | undefined): string => {
  const count = Object.keys(previews ?? {}).length;
  return count > 0 ? formatCount(count, 'preview') : '';
};

/** e.g. "badge (5 previews)" */
export const formatBuiltComponent = ({ id, previews }: Pick<ComponentListObject, 'id' | 'previews'>): string => {
  const count = formatPreviewCount(previews);
  return count ? `${id} (${count})` : id;
};

/**
 * Returns a normalized build plan describing which component segments need rebuilding.
 *
 * The plan consolidates the conditional logic for:
 *  - Full builds (no segment specified) where every segment should be regenerated
 *  - Targeted rebuilds where only the requested segment runs
 *  - Validation sweeps that only rebuild segments with missing artifacts
 *
 * @param segmentToProcess Optional segment identifier coming from the caller
 * @param existingData Previously persisted component output (if any)
 */
const createComponentBuildPlan = (
  segmentToProcess?: ComponentSegment,
  existingData?: TransformComponentTokensResult
): ComponentBuildPlan => {
  const isValidationMode = segmentToProcess === ComponentSegment.Validation;
  const isFullBuild = !segmentToProcess;

  const previewsMissing = !existingData?.code || Object.values(existingData?.previews || {}).some((preview) => !preview?.url);

  return {
    js: isFullBuild || segmentToProcess === ComponentSegment.JavaScript || (isValidationMode && !existingData?.js),
    css: isFullBuild || segmentToProcess === ComponentSegment.Style || (isValidationMode && !existingData?.css),
    previews: isFullBuild || segmentToProcess === ComponentSegment.Previews || (isValidationMode && previewsMissing),
    validationMode: isValidationMode,
  };
};

/**
 * Thrown after a run in which components failed to build or their declarations failed to load, so
 * that `build` and `publish` exit with an error.
 */
export class ComponentBuildError extends Error {
  constructor(
    readonly componentIds: string[],
    readonly invalidDeclarations: string[] = []
  ) {
    const parts = [
      componentIds.length ? `${formatCount(componentIds.length, 'component')} failed to build: ${componentIds.join(', ')}` : '',
      invalidDeclarations.length ? `${formatCount(invalidDeclarations.length, 'declaration')} did not load: ${invalidDeclarations.map((file) => path.basename(file)).join(', ')}` : '',
    ].filter(Boolean);
    super(parts.join('\n'));
    this.name = 'ComponentBuildError';
  }
}

const assertComponentsBuilt = (handoff: Handoff, id: string | undefined, failedIds: string[], options: ProcessComponentsOptions): void => {
  if (!options.failOnError) return;
  const invalid = (handoff.runtimeConfig?.invalidDeclarations ?? [])
    .filter((declaration) => !id || declaration.entityId === id)
    .map((declaration) => path.relative(handoff.workingPath, declaration.path));
  if (failedIds.length > 0 || invalid.length > 0) {
    throw new ComponentBuildError(failedIds, invalid);
  }
};

export type ProcessComponentsOptions = {
  /**
   * Throw a {@link ComponentBuildError} after the run when a component failed. The run still builds
   * every other component first, so one error reports every failure. `start` leaves it off and keeps
   * running.
   */
  failOnError?: boolean;
  /** Collects the id of each component this run built. Components the cache skipped are not added. */
  builtIds?: Set<string>;
  /**
   * Collects the failures of this run. The run then logs nothing, and the caller logs the result. Watch
   * mode uses this to log several runs as one.
   */
  failures?: ComponentBuildFailure[];
  /** Prints one line per component. Watch mode leaves it off for rebuilds. */
  listBuilt?: boolean;
};

/**
 * Process components and generate their code, styles, and previews
 * @param handoff - The Handoff instance containing configuration and state
 * @param id - Optional component ID to process a specific component
 * @param segmentToProcess - Optional segment to update
 * @returns Promise resolving to an array of processed components
 */
export async function processComponents(
  handoff: Handoff,
  id?: string,
  segmentToProcess?: ComponentSegment,
  options: ProcessComponentsOptions = {}
): Promise<ComponentListObject[]> {
  const documentationObject = await handoff.getDocumentationObject();
  const components = documentationObject?.components ?? ({} as CoreTypes.IDocumentationObject['components']);
  // Resolve the component set through the storage-agnostic store (v2). The filesystem store is a
  // read view over `runtimeConfig.entities.components`, so these are the same records the build has
  // always used — rebuilt into the id-keyed map the build logic below expects.
  const runtimeComponents: Record<string, ComponentListObject> = {};
  for (const component of await handoff.store.components.list()) {
    if (component) runtimeComponents[component.id] = component;
  }
  const allComponentIds = Object.keys(runtimeComponents);

  if (id && !runtimeComponents[id]) {
    await removeComponentApi(handoff, id);
    await removeComponentFromSummaryApi(handoff, id);
    await syncComponentArtifacts(handoff, [id]);
    await recordComponentSources(handoff.workingPath, [], allComponentIds);
    assertComponentsBuilt(handoff, id, [], options);
    return [];
  }

  // `start` and `publish` read the sources after every build, cached or not.
  const recordedSources = readComponentSources(handoff.workingPath);

  // Determine which components need building based on cache
  let componentsToBuild: Set<string>;
  let globalDepsChanged = false;
  const rebuildReasons = new Map<string, string>();
  let cache: BuildCache | null = null;
  let currentGlobalDeps = {};
  const componentFileStatesMap: Map<string, Awaited<ReturnType<typeof computeComponentFileStates>>> = new Map();

  // Only use caching when:
  // - No specific component ID is requested (full build scenario)
  // - No specific segment is requested (full build scenario)
  // - Force flag is not set
  const shouldUseCache = !id && !segmentToProcess && !handoff.force;

  if (shouldUseCache) {
    Logger.debug('Loading build cache...');
    cache = await loadBuildCache(handoff);
    currentGlobalDeps = await computeGlobalDepsState(handoff);
    globalDepsChanged = haveGlobalDepsChanged(cache?.globalDeps, currentGlobalDeps);

    if (globalDepsChanged) {
      componentsToBuild = new Set(allComponentIds);
    } else {
      Logger.debug('Global dependencies unchanged');
      // Evaluate each component independently
      for (const componentId of allComponentIds) {
        const currentFileStates = await computeComponentFileStates(handoff, componentId);
        componentFileStatesMap.set(componentId, currentFileStates);

        const cachedEntry = cache?.components?.[componentId];

        if (!cachedEntry) {
          rebuildReasons.set(componentId, 'not cached');
        } else if (await hasComponentChanged(cachedEntry, currentFileStates)) {
          rebuildReasons.set(componentId, 'source changed');
        } else if (!(await checkOutputExists(handoff, componentId))) {
          rebuildReasons.set(componentId, 'output missing');
        } else if (!recordedSources[componentId]) {
          rebuildReasons.set(componentId, 'sources not recorded');
        } else {
          Logger.debug(`Component "${componentId}" is unchanged`);
        }
      }
      componentsToBuild = new Set(rebuildReasons.keys());
    }

    // Prune removed components from cache
    if (cache) {
      pruneRemovedComponents(cache, allComponentIds);
    }
  } else {
    // No caching - build all requested components
    componentsToBuild = new Set(allComponentIds);
  }

  // Calls overlap, so each returns its results instead of adding to shared state.
  const buildComponent = async (runtimeComponentId: string): Promise<ComponentBuildOutcome> => {
    // Select the current component metadata from the runtime config.
    // Separate out `type` to enforce/rewrite it during build.
    const runtimeComponent = runtimeComponents[runtimeComponentId];
    const { type, ...restMetadata } = runtimeComponent;

    // Attempt to load any existing persisted component output (previous build).
    // This is used for incremental/partial rebuilds to retain previously generated segments when not rebuilding all.
    const existingData = await readComponentApi(handoff, runtimeComponentId);

    // Compose the base in-memory data for building this component:
    // - Start from a deep clone of the defaultComponent (to avoid mutation bugs)
    // - Merge in metadata from the current runtime configuration (from config/docs)
    // - Explicitly set `type` (defaults to Element if not provided)

    const componentDefaults = cloneDeep(defaultComponent);

    // If this is NOT a figma component, add the default generic preview.
    // We add it here (before merge) so that if the user explicitly provided previews in 'restMetadata',
    // those will override this default (standard "config overrides defaults" behavior).
    if (!restMetadata.figmaComponentId && !ownsItsPreviews(restMetadata)) {
      componentDefaults.previews = {
        default: {
          title: 'Default',
          values: {},
          url: '',
        },
      };
    }

    let data: TransformComponentTokensResult = {
      ...componentDefaults,
      ...restMetadata,
      type: (type as ComponentType) || ComponentType.Element,
    };

    // buildPlan captures which segments need work for this run.
    const buildPlan = createComponentBuildPlan(segmentToProcess, existingData);

    /**
     * Merge segment data from existing component if this segment is *not* being rebuilt.
     * This ensures that when only one segment (e.g., Javascript, CSS, Previews) is being updated,
     * other fields retain their previous values. This avoids unnecessary overwrites or data loss
     * when doing segmented or partial builds.
     */
    if (existingData) {
      // If we're not building JS, carry forward the previous JS output.
      if (!buildPlan.js) {
        data.js = existingData.js;
      }
      // If we're not building CSS/Sass, keep the earlier CSS and Sass outputs.
      if (!buildPlan.css) {
        data.css = existingData.css;
        data.sass = existingData.sass;
      }
      // If we're not building previews, preserve pre-existing HTML, code snippet, usage, previews,
      // and the code language they were rendered in.
      if (!buildPlan.previews) {
        data.html = existingData.html;
        data.code = existingData.code;
        data.usage = existingData.usage;
        data.previews = existingData.previews;
        data.format = existingData.format;
      }
      /**
       * Always keep validation results from the previous data,
       * unless this run is specifically doing a validation update.
       * This keeps validations current without unnecessary recomputation or accidental removal.
       */
      if (!buildPlan.validationMode) {
        data.validations = existingData.validations;
      }else{
        // in validation mode, we want to keep the properties from the previous build
        // so that we can see the changes to the properties in the validation results
        data.properties = existingData.properties;
      }
    }

    // Components should always have at least one preview variation.
    ensureDefaultPreview(data);

    const inputs = createBuildInputs();
    const runsViteBuildSteps = buildPlan.js || buildPlan.css || buildPlan.previews;
    let viteBuildStartedAtMs = 0;
    if (runsViteBuildSteps) {
      viteBuildStartedAtMs = Date.now();
      Logger.debug(`Building component "${runtimeComponentId}"`);
    }

    // Build JS if needed (new build, validation missing, or explicit segment request).
    if (buildPlan.js) {
      data = await buildComponentJs(data, handoff, inputs);
    }
    // A style error fails only this component, like a script or preview error.
    if (buildPlan.css) {
      try {
        data = await buildComponentCss(data, handoff, inputs);
      } catch (error) {
        recordBuildError(inputs, 'Style build', error);
      }
    }
    // Build previews (HTML, snapshots, etc) if needed.
    if (buildPlan.previews) {
      data = await buildPreviews(
        {
          ...data,
          previews: getBuildPreviews(data),
        },
        handoff,
        components,
        inputs
      );
    }

    /**
     * Run validation if explicitly requested and a hook is configured.
     * This allows custom logic to assess the validity of the generated component data.
     */
    if (buildPlan.validationMode && handoff.config?.hooks?.validateComponent) {
      const validationResults = await handoff.config.hooks.validateComponent(data);
      data.validations = validationResults;
    }

    // Ensure that every property within the properties array/object contains an 'id' field.
    // This guarantees unique identification for property entries, which is useful for updates and API consumers.
    data.properties = ensureIds(data.properties);
    data.previews = getDocumentedPreviews(data.previews);

    const elapsedMs = runsViteBuildSteps ? Date.now() - viteBuildStartedAtMs : 0;
    if (!inputs.failed && runsViteBuildSteps) {
      Logger.debug(buildFinishMessage(data, buildPlan, elapsedMs, rebuildReasons.get(runtimeComponentId)));
    }

    // Write the updated component data to the API file for external access and caching.
    //console.log('data', data);
    await writeComponentApi(runtimeComponentId, data, handoff, []);
    options.builtIds?.add(runtimeComponentId);

    // Build the summary metadata for this component.
    const summary = buildComponentSummary(runtimeComponentId, data);

    // A run that built only the styles adds to the recorded list, so it needs no module graphs.
    const inputFiles = runsViteBuildSteps
      ? await collectBuildInputFiles(handoff, runtimeComponentId, inputs, { moduleGraphs: buildPlan.js || buildPlan.previews })
      : null;
    const sources = inputFiles
      ? {
          id: runtimeComponentId,
          files: collectComponentSources(handoff, runtimeComponentId, inputFiles),
          complete: isFullViteComponentBuild(buildPlan),
        }
      : undefined;

    // Update cache entry for this component after successful build
    if (shouldUseCache) {
      if (!cache) {
        cache = createEmptyCache();
      }
      // Compute file states if not already computed (e.g., when global deps changed)
      const fileStates = componentFileStatesMap.get(runtimeComponentId) ?? (await computeComponentFileStates(handoff, runtimeComponentId));
      if (inputFiles) {
        updateComponentCacheEntry(cache, runtimeComponentId, fileStates, await computeBuildInputStates(inputFiles));
      } else {
        // An incomplete list can miss a changed file, so the next run builds this component again.
        delete cache.components[runtimeComponentId];
      }
    }

    return { summary, failed: inputs.failed, errors: inputs.errors, elapsedMs, sources, sharedStyles: data.sharedStyles };
  };

  const requestedIds = id ? [id] : allComponentIds;
  const idsToBuild = requestedIds.filter((componentId) => componentsToBuild.has(componentId));
  const outcomes = new Map<string, ComponentBuildOutcome>();
  const isParallel = (componentId: string) => BUILDS_IN_PARALLEL[runtimeComponents[componentId].renderer] ?? false;
  const parallelIds = idsToBuild.filter(isParallel);
  const serialIds = idsToBuild.filter((componentId) => !isParallel(componentId));
  const poolSize = Math.min(handoff.config?.build?.concurrency ?? DEFAULT_BUILD_CONCURRENCY, parallelIds.length);
  const startedAtMs = Date.now();
  const idWidth = Math.max(0, ...idsToBuild.map((componentId) => componentId.length));

  const skippedCount = requestedIds.length - idsToBuild.length;
  let endProgress: (() => void) | undefined;
  if (!id && idsToBuild.length > 0) {
    const message = `Building ${formatCount(idsToBuild.length, 'component')}`;
    if (options.listBuilt) Logger.log(`${message}…`);
    else endProgress = Logger.progress(message);
  }

  // Call it after the logs of the component are printed, so that the last line is marked as the last.
  const finishComponent = (componentId: string, outcome: ComponentBuildOutcome): void => {
    outcomes.set(componentId, outcome);
    if (!options.listBuilt) return;
    const previews = formatPreviewCount(outcome.summary.previews).padEnd('99 previews'.length);
    const details = chalk.gray(`${previews}  ${formatDurationMs(outcome.elapsedMs)}`);
    // The error of a failed component is logged at the end of the run.
    Logger.listItem(outcome.failed ? componentId : `${componentId.padEnd(idWidth)}  ${details}`, {
      status: outcome.failed ? 'error' : 'success',
      isLast: outcomes.size === idsToBuild.length,
    });
  };

  try {
    await runPool(parallelIds, poolSize, async (componentId) => {
      const build = () => buildComponent(componentId);
      // A single build prints its log directly.
      finishComponent(componentId, await (poolSize > 1 ? Logger.grouped(build) : build()));
    });
    for (const componentId of serialIds) {
      finishComponent(componentId, await buildComponent(componentId));
    }
  } finally {
    endProgress?.();
  }

  // Builds finish in any order, so read the results in catalog order.
  const built = idsToBuild.map((componentId) => outcomes.get(componentId));
  const failedIds = idsToBuild.filter((componentId) => outcomes.get(componentId).failed);
  const failures = idsToBuild.flatMap((componentId) =>
    outcomes.get(componentId).errors.map(({ step, error }) => ({ componentId, step, error }))
  );
  if (options.failures) {
    options.failures.push(...failures);
  } else {
    logComponentFailures(failures, handoff.workingPath);
    const builtCount = idsToBuild.length - failedIds.length;
    const skippedNote = skippedCount > 0 ? ` (${skippedCount} unchanged)` : '';
    if (builtCount > 0) {
      const subject = id ? formatBuiltComponent(outcomes.get(id).summary) : formatCount(builtCount, 'component');
      Logger.success(`Built ${subject} in ${formatDurationMs(Date.now() - startedAtMs)}${skippedNote}`);
    } else if (idsToBuild.length === 0 && skippedCount > 0) {
      Logger.success(`${formatCount(skippedCount, 'component')} unchanged`);
    }
  }

  // Every component with shared styles writes the same file. The last one in catalog order wins.
  const sharedStyles = built.flatMap((outcome) => outcome.sharedStyles ?? []);
  if (sharedStyles.length > 1) {
    await fs.writeFile(path.resolve(getComponentOutputPath(handoff), SHARED_COMPONENT_CSS_FILE), sharedStyles[sharedStyles.length - 1]);
  }

  const result: ComponentListObject[] = [];
  for (const componentId of requestedIds) {
    // Without its existing summary, a skipped component would disappear from components.json.
    const summary = outcomes.get(componentId)?.summary ?? (await readComponentMetadataApi(handoff, componentId));
    if (summary) result.push(summary);
  }

  // Save the updated cache
  if (shouldUseCache && cache) {
    cache.globalDeps = currentGlobalDeps;
    await saveBuildCache(handoff, cache);
  }

  // Always merge and write summary file, even if no components processed
  const isFullRebuild = !id;
  const builtSources = built.flatMap((outcome) => outcome.sources ?? []);
  await recordComponentSources(handoff.workingPath, builtSources, isFullRebuild ? allComponentIds : undefined);
  await updateComponentSummaryApi(handoff, result, isFullRebuild);
  await syncComponentArtifacts(handoff);

  assertComponentsBuilt(handoff, id, failedIds, options);

  return result;
}

/**
 * Build a summary for the component list
 * @param id
 * @param data
 * @returns
 */
const buildComponentSummary = (id: string, data: TransformComponentTokensResult): ComponentListObject => {
  return {
    id,
    title: data.title,
    description: data.description,
    type: data.type,
    group: data.group,
    image: data.image ? data.image : '',
    figma: data.figma ? data.figma : '',
    categories: data.categories ? data.categories : [],
    tags: data.tags ? data.tags : [],
    properties: data.properties,
    previews: getDocumentedPreviews(data.previews),
    path: buildComponentDetailUrl(id, process.env.HANDOFF_APP_BASE_PATH ?? ''),
    ...(data.renderer ? { renderer: data.renderer } : {}),
    ...(data.sourceFormat ? { sourceFormat: data.sourceFormat } : {}),
  };
};

export default processComponents;
