import fs from 'fs-extra';
import { Types as HandoffTypes } from 'handoff-core';
import * as stream from 'node:stream';
import path from 'path';
import type Handoff from '..';
import { zipAssets } from '../pipeline/archive';
import { writeAssets, writeSvgSprite } from '../pipeline/documentation';
import { getAPIPath } from '../transformers/preview/component/api';
import { formatCount } from '../utils/duration';
import { ensureHandoffDirectory } from '../utils/handoff-directory';
import { Logger } from '../utils/logger';
import { resolveIconifySvg } from './iconify';
import {
  mergeAssetCollection,
  readWorkspaceAssetSet,
  toAssetObject,
  type WorkspaceAssetEntry,
  type WorkspaceAssetObject,
} from './manifest';

export { mergeAssetCollection, readWorkspaceAssetSet, toAssetObject } from './manifest';

/** File, next to `tokens.json`, that holds the logo set's usage rules for the logo page. */
export const LOGO_GUIDELINES_FILE = 'logo-guidelines.json';

const emptyDocumentationObject = (): HandoffTypes.IDocumentationObject =>
  ({
    timestamp: new Date().toISOString(),
    localStyles: { color: [], typography: [], effect: [] },
    components: {},
    assets: { icons: [], logos: [] },
  }) as unknown as HandoffTypes.IDocumentationObject;

const readSvg = async (entry: WorkspaceAssetEntry, handoff: Handoff): Promise<string> => {
  if (entry.svg) return entry.svg;
  if (entry.file) {
    if (!fs.existsSync(entry.file)) throw new Error(`SVG file not found: ${entry.file}`);
    return (await fs.readFile(entry.file, 'utf8')).trim();
  }
  ensureHandoffDirectory(handoff.workingPath);
  return resolveIconifySvg(entry.iconify!, {
    workingPath: handoff.workingPath,
    cacheDir: path.resolve(handoff.workingPath, '.handoff', '.cache', 'iconify'),
    allowFetch: handoff.config?.assets?.icons?.iconify?.fetch !== false,
  });
};

const toAssets = (entries: WorkspaceAssetEntry[], handoff: Handoff): Promise<WorkspaceAssetObject[]> =>
  Promise.all(entries.map(async (entry) => toAssetObject(entry, await readSvg(entry, handoff))));

const writeIfChanged = async (file: string, content: string): Promise<boolean> => {
  if (fs.existsSync(file) && (await fs.readFile(file, 'utf8')) === content) return false;
  await fs.ensureDir(path.dirname(file));
  await fs.writeFile(file, content);
  return true;
};

const writeZip = async (assets: HandoffTypes.IAssetObject[], file: string) => {
  const destination = await zipAssets(assets, fs.createWriteStream(file));
  await stream.promises.finished(destination);
};

/** Remove the bodies of workspace assets an earlier run wrote that are no longer present. */
const removeStaleBodies = async (
  handoff: Handoff,
  collection: 'icons' | 'logos',
  previous: HandoffTypes.IAssetObject[],
  next: HandoffTypes.IAssetObject[]
) => {
  const kept = new Set(next.map((asset) => asset.path));
  const folder = path.join(getAPIPath(handoff), 'assets', collection);
  for (const asset of previous) {
    if ((asset as Partial<WorkspaceAssetObject>).source === 'workspace' && !kept.has(asset.path)) {
      await fs.remove(path.join(folder, asset.path));
    }
  }
};

/**
 * Add the icons and logos configured under `assets` to the Figma export. Writes the same outputs as
 * `fetch`: the `assets` entries in `tokens.json`, `public/api/assets/{icons,logos}`, the icon sprite,
 * and `icons.zip` / `logos.zip`. A workspace asset replaces a Figma asset with the same id. Runs
 * without a Figma token. Does nothing when `assets` is not configured.
 */
export const applyWorkspaceAssets = async (handoff: Handoff): Promise<void> => {
  const config = handoff.config?.assets;
  const set = readWorkspaceAssetSet(handoff.workingPath, config);
  if (!set) return;

  const [icons, logos] = await Promise.all([toAssets(set.icons, handoff), toAssets(set.logos, handoff)]);

  const tokensPath = handoff.getTokensFilePath();
  const existing = ((await fs.pathExists(tokensPath)) ? await fs.readJSON(tokensPath) : null) as HandoffTypes.IDocumentationObject | null;
  const documentationObject = existing ?? emptyDocumentationObject();
  const previous = { icons: documentationObject.assets?.icons ?? [], logos: documentationObject.assets?.logos ?? [] };
  const next = {
    // A collection with no workspace source keeps the Figma assets unchanged.
    icons: config?.icons ? mergeAssetCollection(previous.icons, icons) : previous.icons,
    logos: config?.logos ? mergeAssetCollection(previous.logos, logos) : previous.logos,
  };
  documentationObject.assets = { ...documentationObject.assets, ...next };

  const tokensChanged = await writeIfChanged(tokensPath, JSON.stringify(documentationObject, null, 2));
  if (tokensChanged) handoff.clearCaches();

  const guidelinesPath = path.join(handoff.getOutputPath(), LOGO_GUIDELINES_FILE);
  if (set.logoGuidelines) {
    await writeIfChanged(guidelinesPath, JSON.stringify(set.logoGuidelines, null, 2));
  } else if (config?.logos) {
    await fs.remove(guidelinesPath);
  }

  const createZipFiles = process.env.HANDOFF_CREATE_ASSETS_ZIP_FILES !== 'false';
  for (const collection of ['icons', 'logos'] as const) {
    if (!config?.[collection]) continue;
    await removeStaleBodies(handoff, collection, previous[collection], next[collection]);
    await writeAssets(handoff, next[collection], collection);
    if (collection === 'icons') await writeSvgSprite(handoff, next.icons);
    const zipPath = collection === 'icons' ? handoff.getIconsZipFilePath() : handoff.getLogosZipFilePath();
    if (createZipFiles && (tokensChanged || !fs.existsSync(zipPath))) await writeZip(next[collection], zipPath);
  }

  const counts = [config?.icons && formatCount(icons.length, 'icon'), config?.logos && formatCount(logos.length, 'logo')].filter(Boolean);
  Logger.success(`Read ${counts.join(' and ')}`);
};
