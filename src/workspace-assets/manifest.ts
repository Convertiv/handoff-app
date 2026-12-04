import fs from 'fs-extra';
import { Types as HandoffTypes } from 'handoff-core';
import path from 'path';
import type { LogoGuidelines, WorkspaceAssetsConfig } from '../types/config';

/** An icon or logo read from the workspace, before its SVG body is resolved. */
export interface WorkspaceAssetEntry {
  /** Stable id: the asset page route segment and the file name without `.svg`. */
  id: string;
  name: string;
  /** Absolute path of the SVG file. */
  file?: string;
  /** Inline SVG markup. */
  svg?: string;
  /** Iconify id, `prefix:name`. */
  iconify?: string;
  group?: string;
  tags: string[];
  description?: string;
  /** Logos only: the background the variant is designed for (a CSS color or `light` / `dark`). */
  background?: string;
}

/** An asset the docs app renders. `source` marks entries this step owns, so a later run can replace them. */
export type WorkspaceAssetObject = HandoffTypes.IAssetObject & { source: 'workspace'; background?: string };

export interface WorkspaceAssetSet {
  icons: WorkspaceAssetEntry[];
  logos: WorkspaceAssetEntry[];
  logoGuidelines: LogoGuidelines | null;
}

const asString = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

const asStringList = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
    : [];

/** Lowercase, hyphenated id that is safe as a file name and a URL segment. */
export const slugifyAssetId = (value: string): string =>
  value
    .replace(/\.svg$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

/** Title-cased display name from a file name or id. */
export const humanizeAssetId = (value: string): string =>
  slugifyAssetId(value)
    .split('-')
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');

/** The search string the icons page filters on (it lowercases the query and folds non-word runs to a space). */
export const buildAssetIndex = (entry: Pick<WorkspaceAssetEntry, 'id' | 'name' | 'group' | 'tags'>): string =>
  [entry.id, entry.name, entry.group, ...entry.tags]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[\W_]+/g, ' ')
    .trim();

const readJson = (file: string): unknown => {
  try {
    return fs.readJSONSync(file);
  } catch (error) {
    throw new Error(`Could not read asset manifest ${file}: ${(error as Error).message}`);
  }
};

const listSvgFiles = (dir: string | undefined): string[] => {
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return [];
  return fs
    .readdirSync(dir)
    .filter((file) => file.toLowerCase().endsWith('.svg'))
    .sort((a, b) => a.localeCompare(b))
    .map((file) => path.join(dir, file));
};

/**
 * Normalize one manifest record. Accepts the documented shape and the earlier
 * `{ id, name, source: { type, iconifyId | path }, category, usage }` shape.
 */
const normalizeEntry = (
  raw: Record<string, unknown>,
  manifestDir: string,
  assetDir: string | undefined
): Omit<WorkspaceAssetEntry, 'id'> & { id?: string } => {
  const source = raw.source && typeof raw.source === 'object' ? (raw.source as Record<string, unknown>) : {};
  const fileRef = asString(raw.file) ?? asString(source.path) ?? asString(source.file);
  // A manifest `file` resolves against the asset directory first, then against the manifest.
  let file: string | undefined;
  if (fileRef) {
    const inDir = assetDir ? path.resolve(assetDir, fileRef) : undefined;
    file = inDir && fs.existsSync(inDir) ? inDir : path.resolve(manifestDir, fileRef);
  }
  return {
    id: asString(raw.id),
    name: asString(raw.name) ?? '',
    file,
    svg: asString(raw.svg) ?? asString(source.svg),
    iconify: asString(raw.iconify) ?? asString(source.iconifyId) ?? asString(source.iconify),
    group: asString(raw.group) ?? asString(raw.category),
    tags: asStringList(raw.tags),
    description: asString(raw.description) ?? asString(raw.usage),
    background: asString(raw.background),
  };
};

const finalizeEntries = (entries: Array<Omit<WorkspaceAssetEntry, 'id'> & { id?: string }>, kind: string): WorkspaceAssetEntry[] => {
  const byId = new Map<string, WorkspaceAssetEntry>();
  for (const entry of entries) {
    const rawId = entry.id || entry.name || (entry.file ? path.basename(entry.file) : entry.iconify) || '';
    const id = slugifyAssetId(rawId);
    if (!id) {
      throw new Error(`A workspace ${kind} entry has no id, name or file.`);
    }
    if (!entry.file && !entry.svg && !entry.iconify) {
      throw new Error(`Workspace ${kind} "${id}" has no file, svg or iconify source.`);
    }
    // The manifest comes first, so a later folder file with the same id never overrides it.
    if (byId.has(id)) continue;
    byId.set(id, { ...entry, id, name: entry.name || humanizeAssetId(rawId) });
  }
  return Array.from(byId.values());
};

const resolveDir = (workingPath: string, dir?: string) => (dir ? path.resolve(workingPath, dir) : undefined);

/** Read the configured icon folder and manifest. A manifest is a list, or `{ icons: [...] }`. */
export const readIconSource = (workingPath: string, config: WorkspaceAssetsConfig['icons']): WorkspaceAssetEntry[] => {
  if (!config) return [];
  const dir = resolveDir(workingPath, config.dir);
  const entries: Array<Omit<WorkspaceAssetEntry, 'id'> & { id?: string }> = [];
  if (config.manifest) {
    const manifestPath = path.resolve(workingPath, config.manifest);
    const raw = readJson(manifestPath) as unknown;
    const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? (raw as Record<string, unknown>).icons : undefined;
    if (!Array.isArray(list)) {
      throw new Error(`Icon manifest ${manifestPath} must be a list or an object with an "icons" list.`);
    }
    for (const item of list) {
      if (item && typeof item === 'object') entries.push(normalizeEntry(item as Record<string, unknown>, path.dirname(manifestPath), dir));
    }
  }
  const listed = new Set(entries.map((entry) => entry.file).filter(Boolean));
  for (const file of listSvgFiles(dir)) {
    if (!listed.has(file)) entries.push({ name: '', file, tags: [] });
  }
  return finalizeEntries(entries, 'icon');
};

/**
 * Read the configured logo folder and manifest. The manifest holds the set's usage rules and a
 * `variants` list; each SVG in the folder that no variant names becomes a variant too.
 */
export const readLogoSource = (
  workingPath: string,
  config: WorkspaceAssetsConfig['logos']
): { logos: WorkspaceAssetEntry[]; guidelines: LogoGuidelines | null } => {
  if (!config) return { logos: [], guidelines: null };
  const dir = resolveDir(workingPath, config.dir);
  const entries: Array<Omit<WorkspaceAssetEntry, 'id'> & { id?: string }> = [];
  let guidelines: LogoGuidelines | null = null;
  if (config.manifest) {
    const manifestPath = path.resolve(workingPath, config.manifest);
    const raw = readJson(manifestPath);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`Logo manifest ${manifestPath} must be an object with a "variants" list.`);
    }
    const record = raw as Record<string, unknown>;
    const variants = Array.isArray(record.variants) ? record.variants : [];
    for (const item of variants) {
      if (item && typeof item === 'object') entries.push(normalizeEntry(item as Record<string, unknown>, path.dirname(manifestPath), dir));
    }
    const candidate: LogoGuidelines = {
      name: asString(record.name),
      description: asString(record.description),
      clearSpace: asString(record.clearSpace) ?? asString(record.clearspace),
      minWidth: asString(record.minWidth) ?? (typeof record.minWidth === 'number' ? `${record.minWidth}px` : undefined),
      donts: [...asStringList(record.donts), ...asStringList(record.doNot)],
    };
    const hasGuidelines = Boolean(
      candidate.name || candidate.description || candidate.clearSpace || candidate.minWidth || candidate.donts.length
    );
    guidelines = hasGuidelines ? candidate : null;
  }
  const listed = new Set(entries.map((entry) => entry.file).filter(Boolean));
  for (const file of listSvgFiles(dir)) {
    if (!listed.has(file)) entries.push({ name: '', file, tags: [] });
  }
  return { logos: finalizeEntries(entries, 'logo'), guidelines };
};

/** Read every configured workspace asset source. Returns `null` when `assets` is not configured. */
export const readWorkspaceAssetSet = (workingPath: string, config?: WorkspaceAssetsConfig): WorkspaceAssetSet | null => {
  if (!config || (!config.icons && !config.logos)) return null;
  const icons = readIconSource(workingPath, config.icons);
  const { logos, guidelines } = readLogoSource(workingPath, config.logos);
  return { icons, logos, logoGuidelines: guidelines };
};

/** Build the asset object the docs app and `publish assets` read, from an entry and its SVG body. */
export const toAssetObject = (entry: WorkspaceAssetEntry, svg: string): WorkspaceAssetObject => {
  const asset: WorkspaceAssetObject = {
    path: `${entry.id}.svg`,
    name: entry.name,
    icon: entry.id,
    index: buildAssetIndex(entry),
    size: Buffer.byteLength(svg),
    data: svg,
    source: 'workspace',
  };
  if (entry.description) asset.description = entry.description;
  if (entry.background) asset.background = entry.background;
  return asset;
};

/**
 * Merge workspace assets into a collection from `tokens.json`. Entries an earlier run added are
 * dropped first, so a removed file disappears. On an id clash the workspace asset wins and takes the
 * Figma asset's position.
 */
export const mergeAssetCollection = (
  existing: HandoffTypes.IAssetObject[] | undefined,
  local: WorkspaceAssetObject[]
): HandoffTypes.IAssetObject[] => {
  const base = (existing ?? []).filter((asset) => (asset as Partial<WorkspaceAssetObject>).source !== 'workspace');
  const localById = new Map(local.map((asset) => [asset.icon, asset]));
  const merged: HandoffTypes.IAssetObject[] = base.map((asset) => {
    const replacement = localById.get(asset.icon);
    if (!replacement) return asset;
    localById.delete(asset.icon);
    return replacement;
  });
  return [...merged, ...localById.values()];
};
