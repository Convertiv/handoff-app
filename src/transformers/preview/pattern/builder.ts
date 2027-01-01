import chalk from 'chalk';
import fs from 'fs-extra';
import path from 'path';
import { buildPatternDetailUrl } from '../../../artifacts/url';
import Handoff from '../../../index';
import { formatCount, formatDurationMs } from '../../../utils/duration';
import { Logger } from '../../../utils/logger';
import {
  resolveComponentArtifactPresence,
  resolveSharedArtifactPresence,
  type ComponentArtifactPresence,
  type SharedArtifactPresence,
} from '../component/shared-artifacts';
import { PatternListObject, PatternObject } from '../types';
import { readPatternSummaryApi, syncPatternArtifacts, writePatternApi, writePatternHtml, writePatternSummaryApi } from './api';
import { composePatternHtml } from './html';

export type ProcessPatternsOptions = {
  /** When set, only these pattern ids are recomposed; others keep existing artifacts. */
  onlyPatternIds?: Set<string>;
  /** Prints one line per pattern. Watch mode leaves it off for rebuilds. */
  listBuilt?: boolean;
  /**
   * Throw a {@link PatternBuildError} after the run when a pattern was not built. The run still builds
   * every other pattern first. `start` leaves it off and keeps running.
   */
  failOnError?: boolean;
};

export class PatternBuildError extends Error {
  constructor(readonly patternIds: string[]) {
    super(`${formatCount(patternIds.length, 'pattern')} failed to build: ${patternIds.join(', ')}`);
    this.name = 'PatternBuildError';
  }
}

/**
 * Returns pattern ids whose declarations reference any of the given component ids.
 */
export const getPatternIdsReferencingComponents = (handoff: Handoff, componentIds: string[]): string[] => {
  if (componentIds.length === 0) {
    return [];
  }
  const idSet = new Set(componentIds);
  const runtimePatterns = handoff.runtimeConfig?.entities.patterns ?? {};
  const result: string[] = [];

  for (const patternId of Object.keys(runtimePatterns)) {
    const pattern = runtimePatterns[patternId];
    if (pattern.components?.some((ref) => idSet.has(ref.id))) {
      result.push(patternId);
    }
  }

  return result;
};

type PatternBuildResult = {
  /** Null when none of the components could be added. */
  data: PatternListObject | null;
  addedCount: number;
  warnings: string[];
  error?: string;
};

/** One reason per line. A repeated reason is listed once with a count. */
const summarizeReasons = (reasons: string[]): string => {
  const counts = new Map<string, number>();
  for (const reason of reasons) {
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  return Array.from(counts, ([reason, count]) => (count > 1 ? `${reason} (x${count})` : reason)).join('\n');
};

async function buildPattern(
  handoff: Handoff,
  patternId: string,
  pattern: PatternObject,
  componentOutputDir: string,
  basePath: string,
  sharedArtifacts: SharedArtifactPresence
): Promise<PatternBuildResult> {
  const fragments: { componentId: string; html: string }[] = [];
  // Composition is what drops a ref, so it is also what reports why. Discovery recorded its reason
  // without logging it, and that reason is more precise than the one this loop can build.
  const skipped: string[] = [];
  const composedWithFallback: string[] = [];

  for (const ref of pattern.components) {
    if (ref.resolved === false && !ref.resolvedPreview) {
      skipped.push(ref.unresolvedReason ?? `component "${ref.id}" did not resolve`);
      continue;
    }

    const previewKey = ref.resolvedPreview || ref.preview;
    if (!previewKey) {
      skipped.push(ref.unresolvedReason ?? `component "${ref.id}" has no preview to render`);
      ref.resolved = false;
      continue;
    }
    const htmlFileName = `${ref.id}-${previewKey}.html`;
    const htmlFilePath = path.resolve(componentOutputDir, htmlFileName);

    if (!fs.existsSync(htmlFilePath)) {
      skipped.push(ref.unresolvedReason ?? `preview "${previewKey}" of component "${ref.id}" was not built (${htmlFileName})`);
      ref.resolved = false;
      continue;
    }

    ref.resolved = true;
    if (ref.unresolvedReason) {
      composedWithFallback.push(ref.unresolvedReason);
    }
    const html = await fs.readFile(htmlFilePath, 'utf8');
    fragments.push({ componentId: ref.id, html });
  }

  const total = formatCount(pattern.components.length, 'component');
  const warnings: string[] = [];
  if (fragments.length === 0) {
    const error = `Pattern "${patternId}" was not built\n${summarizeReasons(skipped) || 'It has no components'}`;
    return { data: null, addedCount: 0, warnings, error };
  }
  if (skipped.length > 0) {
    warnings.push(`Pattern "${patternId}" is missing ${skipped.length} of ${total}\n${summarizeReasons(skipped)}`);
  }
  if (composedWithFallback.length > 0) {
    warnings.push(
      `Pattern "${patternId}" uses a fallback for ${composedWithFallback.length} of ${total}\n${summarizeReasons(composedWithFallback)}`
    );
  }

  // Resolve component-owned artifact presence for each composed component so the pattern references
  // only the stylesheets that actually exist (no dangling references for style-less components).
  const componentArtifacts = new Map<string, ComponentArtifactPresence>();
  for (const fragment of fragments) {
    if (!componentArtifacts.has(fragment.componentId)) {
      componentArtifacts.set(fragment.componentId, resolveComponentArtifactPresence(handoff, fragment.componentId));
    }
  }

  const composedHtml = composePatternHtml(patternId, pattern.title, fragments, basePath, sharedArtifacts, componentArtifacts);
  const patternUrl = `${patternId}.html`;

  const patternData: PatternListObject = {
    ...pattern,
    id: patternId,
    url: patternUrl,
    path: buildPatternDetailUrl(patternId, basePath),
  };

  await writePatternHtml(patternId, composedHtml, handoff);
  await writePatternApi(patternId, patternData, handoff);

  Logger.debug(`Built pattern: ${patternId} (${fragments.length} component(s))`);
  return { data: patternData, addedCount: fragments.length, warnings };
}

/**
 * Process all pattern declarations and compose their HTML from pre-built
 * component preview files. This function must run AFTER buildComponents
 * so that all component preview HTML files already exist on disk.
 */
export async function processPatterns(handoff: Handoff, options?: ProcessPatternsOptions): Promise<PatternListObject[]> {
  // Resolve the pattern set through the storage-agnostic store (v2). The filesystem store is a read
  // view over `runtimeConfig.entities.patterns`, so these are the same records the build has always
  // used — rebuilt into the id-keyed map the build logic below expects.
  const runtimePatterns: Record<string, PatternListObject> = {};
  for (const pattern of await handoff.store.patterns.list()) {
    runtimePatterns[pattern.id] = pattern;
  }
  const patternIds = Object.keys(runtimePatterns);
  const onlyPatternIds = options?.onlyPatternIds;
  const isPartial = onlyPatternIds !== undefined;

  if (patternIds.length === 0) {
    await syncPatternArtifacts(handoff, []);
    await writePatternSummaryApi(handoff, []);
    return [];
  }

  const componentOutputDir = path.resolve(handoff.workingPath, 'public/api/component');
  const basePath = process.env.HANDOFF_APP_BASE_PATH ?? '';
  // Resolve the shared/global artifacts once so composed patterns reference `component/main.css` and
  // `component/main.js` only when present (deduplicated to a single global script per page).
  const sharedArtifacts = resolveSharedArtifactPresence(handoff);
  const startedAtMs = Date.now();
  // Logged after the list, so that they do not split the list.
  const warnings: string[] = [];
  const errors = new Map<string, string>();
  const build = async (patternId: string): Promise<PatternBuildResult> => {
    const result = await buildPattern(handoff, patternId, runtimePatterns[patternId], componentOutputDir, basePath, sharedArtifacts);
    warnings.push(...result.warnings);
    if (result.error) errors.set(patternId, result.error);
    return result;
  };
  const logProblems = () => {
    warnings.forEach((warning) => Logger.warn(warning));
    errors.forEach((error) => Logger.error(error));
  };
  const assertPatternsBuilt = () => {
    // A partial run also retries other patterns that have no output yet. Their errors do not fail the run.
    const failedIds = [...errors.keys()].filter((patternId) => !onlyPatternIds || onlyPatternIds.has(patternId));
    if (options?.failOnError && failedIds.length > 0) throw new PatternBuildError(failedIds);
  };

  if (!isPartial) {
    const result: PatternListObject[] = [];
    const idWidth = Math.max(...patternIds.map((patternId) => patternId.length));
    if (options?.listBuilt) Logger.log(`Building ${formatCount(patternIds.length, 'pattern')}…`);

    for (const [index, patternId] of patternIds.entries()) {
      const pattern = runtimePatterns[patternId];
      const { data, addedCount, warnings: patternWarnings } = await build(patternId);
      if (data) result.push(data);
      if (!options?.listBuilt) continue;
      const total = formatCount(pattern.components.length, 'component');
      const details = chalk.gray(addedCount < pattern.components.length ? `${addedCount} of ${total}` : total);
      Logger.listItem(data ? `${patternId.padEnd(idWidth)}  ${details}` : patternId, {
        status: !data ? 'error' : patternWarnings.length > 0 ? 'warning' : 'success',
        isLast: index === patternIds.length - 1,
      });
    }
    logProblems();

    await syncPatternArtifacts(handoff, result.map((p) => p.id));
    await writePatternSummaryApi(handoff, result);
    if (result.length > 0) Logger.success(`Built ${formatCount(result.length, 'pattern')} in ${formatDurationMs(Date.now() - startedAtMs)}`);
    assertPatternsBuilt();
    return result;
  }

  if (onlyPatternIds.size === 0) {
    const existing = await readPatternSummaryApi(handoff);
    return existing ?? [];
  }

  const existingList = await readPatternSummaryApi(handoff);
  if (!existingList) {
    Logger.warn('Partial pattern rebuild requested but patterns.json is missing; rebuilding all patterns.');
    try {
      return await processPatterns(handoff, { failOnError: options?.failOnError });
    } catch (error) {
      // The full rebuild fails for any pattern. Only the requested ones fail this run.
      if (!(error instanceof PatternBuildError)) throw error;
      const failedIds = error.patternIds.filter((patternId) => onlyPatternIds.has(patternId));
      if (failedIds.length > 0) throw new PatternBuildError(failedIds);
      return (await readPatternSummaryApi(handoff)) ?? [];
    }
  }

  const existingById = new Map(existingList.map((p) => [p.id, p]));

  for (const patternId of patternIds) {
    if (onlyPatternIds.has(patternId)) {
      const { data: built } = await build(patternId);
      if (built) {
        existingById.set(patternId, built);
      } else {
        existingById.delete(patternId);
      }
    } else if (!existingById.has(patternId)) {
      const { data: built } = await build(patternId);
      if (built) {
        existingById.set(patternId, built);
      }
    }
  }

  logProblems();

  const merged: PatternListObject[] = [];
  for (const patternId of patternIds) {
    const entry = existingById.get(patternId);
    if (entry) {
      merged.push(entry);
    }
  }

  await syncPatternArtifacts(handoff, merged.map((p) => p.id));
  await writePatternSummaryApi(handoff, merged);
  Logger.success(`Built ${onlyPatternIds.size} of ${formatCount(patternIds.length, 'pattern')} in ${formatDurationMs(Date.now() - startedAtMs)}`);
  assertPatternsBuilt();

  return merged;
}

export default processPatterns;
