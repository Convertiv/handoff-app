/**
 * Workspace token sources (`tokens.sources`): reads DTCG files from the working directory into the
 * same `tokens.json` that a Figma `fetch` writes, so the foundations pages, `publish tokens`,
 * checkout and the registry read them unchanged.
 */
import fs from 'fs-extra';
import type { Types as CoreTypes } from 'handoff-core';
import path from 'path';
import { glob } from 'tinyglobby';
import type Handoff from '../index';
import { resolveTokenSources } from '../config/token-sources';
import { HandoffConfigError } from '../config/errors';
import type { TokenSource } from '../types/config';
import { formatCount } from '../utils/duration';
import { Logger } from '../utils/logger';
import { convertDtcg, type DtcgDocument, type LocalStyles } from './dtcg';
import { mergeWorkspaceTokens } from './merge';
import { buildCustomFonts, buildStyles } from '../pipeline/styles';

export { convertDtcg, WORKSPACE_TOKEN_ID_PREFIX } from './dtcg';
export { mergeWorkspaceTokens } from './merge';

/** The configured token sources. An empty list means the workspace has none. */
export const getTokenSources = (handoff: Handoff): TokenSource[] => resolveTokenSources(handoff.config?.tokens);

/** Reads every file that the sources select. A file selected by two sources is read once, for the first. */
export const readTokenSources = async (workingPath: string, sources: TokenSource[]): Promise<DtcgDocument[]> => {
  const documents: DtcgDocument[] = [];
  const seen = new Set<string>();
  for (const [sourceIndex, source] of sources.entries()) {
    const files = (await glob(source.include, { cwd: workingPath, ignore: source.exclude ?? [], absolute: true, onlyFiles: true })).sort();
    if (files.length === 0) {
      Logger.warn(`tokens.sources[${sourceIndex}] matches no files: ${source.include.join(', ')}`);
    }
    for (const file of files) {
      if (seen.has(file)) continue;
      seen.add(file);
      let content: unknown;
      try {
        content = await fs.readJSON(file);
      } catch (error) {
        throw new HandoffConfigError(`Could not read token file ${path.relative(workingPath, file)}: ${(error as Error).message}`);
      }
      documents.push({ file: path.relative(workingPath, file), content, brand: source.brand, sourceIndex });
    }
  }
  return documents;
};

/** Reads the configured sources into `localStyles`, and logs what was skipped. */
export const loadWorkspaceTokens = async (handoff: Handoff, sources = getTokenSources(handoff)): Promise<LocalStyles> => {
  const documents = await readTokenSources(handoff.workingPath, sources);
  const { localStyles, warnings, skipped } = convertDtcg(documents);
  warnings.forEach((warning) => Logger.warn(`Token skipped: ${warning}`));
  const skippedTypes = Object.entries(skipped)
    .map(([type, count]) => `${count} ${type}`)
    .join(', ');
  Logger.success(
    `Read ${formatCount(documents.length, 'token file')}: ${localStyles.color.length} colors, ${localStyles.typography.length} typography styles, ${localStyles.effect.length} effects` +
      (skippedTypes ? `. Not shown on a foundations page: ${skippedTypes}` : '')
  );
  return localStyles;
};

const withoutTimestamp = (doc: CoreTypes.IDocumentationObject | undefined) => JSON.stringify({ ...doc, timestamp: undefined });

/**
 * Merges the workspace tokens into `base` (or the current `tokens.json` when `base` is not given)
 * and writes `tokens.json`. The file is rewritten only when its content changes, so the component
 * build cache, which watches it, stays valid. Returns the merged document and whether it changed.
 */
export const writeWorkspaceTokens = async (
  handoff: Handoff,
  base?: CoreTypes.IDocumentationObject
): Promise<{ documentationObject: CoreTypes.IDocumentationObject; changed: boolean }> => {
  const tokensPath = handoff.getTokensFilePath();
  const previous: CoreTypes.IDocumentationObject | undefined = (await fs.pathExists(tokensPath))
    ? await fs.readJSON(tokensPath).catch((): undefined => undefined)
    : undefined;
  const local = await loadWorkspaceTokens(handoff);
  const merged = mergeWorkspaceTokens(base ?? previous, local);
  const changed = withoutTimestamp(merged) !== withoutTimestamp(previous);
  const documentationObject = {
    ...merged,
    timestamp: changed ? new Date().toISOString() : (previous?.timestamp ?? new Date().toISOString()),
  };
  if (changed) {
    await fs.ensureDir(path.dirname(tokensPath));
    await fs.writeJSON(tokensPath, documentationObject, { spaces: 2 });
  }
  handoff.clearCaches();
  return { documentationObject, changed };
};

/**
 * Brings `tokens.json` and the generated token files up to date with `tokens.sources` before a
 * build, `start` or `dev`. Needs no Figma connection. Does nothing when no sources are configured.
 */
export const syncWorkspaceTokens = async (handoff: Handoff): Promise<void> => {
  if (getTokenSources(handoff).length === 0) return;
  const { documentationObject, changed } = await writeWorkspaceTokens(handoff);
  if (changed || !(await fs.pathExists(handoff.getVariablesFilePath()))) {
    await buildCustomFonts(handoff, documentationObject);
    await buildStyles(handoff, documentationObject);
  }
};
