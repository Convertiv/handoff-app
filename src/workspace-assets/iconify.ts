import fs from 'fs-extra';
import path from 'path';

/** One icon in an Iconify JSON collection (`@iconify/json` or `@iconify-json/<prefix>`). */
interface IconifyIcon {
  body: string;
  width?: number;
  height?: number;
  left?: number;
  top?: number;
}

interface IconifyCollection {
  prefix: string;
  icons: Record<string, IconifyIcon>;
  aliases?: Record<string, Partial<IconifyIcon> & { parent: string }>;
  width?: number;
  height?: number;
  left?: number;
  top?: number;
}

export interface IconifyResolveOptions {
  /** Directory module resolution starts from (the working directory). */
  workingPath: string;
  /** Directory that holds SVGs fetched from the Iconify API between runs. */
  cacheDir: string;
  /** Fetch from the Iconify API when no local collection has the icon. */
  allowFetch: boolean;
  /** Iconify API origin. */
  apiUrl?: string;
}

const ICONIFY_ID = /^([a-z0-9]+(?:-[a-z0-9]+)*):([a-z0-9]+(?:-[a-z0-9]+)*)$/;

export const parseIconifyId = (id: string): { prefix: string; name: string } | null => {
  const match = ICONIFY_ID.exec(id.trim());
  return match ? { prefix: match[1], name: match[2] } : null;
};

const collectionCache = new Map<string, IconifyCollection | null>();

/** Load a collection from `@iconify-json/<prefix>` or `@iconify/json` installed in the workspace. */
const loadCollection = (prefix: string, workingPath: string): IconifyCollection | null => {
  const key = `${workingPath}\0${prefix}`;
  if (collectionCache.has(key)) return collectionCache.get(key) ?? null;
  const candidates = [`@iconify-json/${prefix}/icons.json`, `@iconify/json/json/${prefix}.json`];
  let collection: IconifyCollection | null = null;
  for (const request of candidates) {
    try {
      const file = require.resolve(request, { paths: [workingPath] });
      collection = fs.readJSONSync(file) as IconifyCollection;
      break;
    } catch {
      // Not installed; try the next package.
    }
  }
  collectionCache.set(key, collection);
  return collection;
};

/** Render one icon from a loaded collection, following one level of alias. */
export const renderFromCollection = (collection: IconifyCollection, name: string): string | null => {
  let icon: Partial<IconifyIcon> | undefined = collection.icons[name];
  if (!icon) {
    const alias = collection.aliases?.[name];
    const parent = alias ? collection.icons[alias.parent] : undefined;
    if (!alias || !parent) return null;
    icon = { ...parent, ...alias };
  }
  if (!icon.body) return null;
  const width = icon.width ?? collection.width ?? 16;
  const height = icon.height ?? collection.height ?? 16;
  const left = icon.left ?? collection.left ?? 0;
  const top = icon.top ?? collection.top ?? 0;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${left} ${top} ${width} ${height}">${icon.body}</svg>`;
};

/**
 * Resolve an Iconify id to SVG markup. Order: an installed Iconify JSON package, the on-disk cache,
 * then the Iconify API (when allowed). Fetched SVGs go to the cache, so later runs work offline.
 */
export const resolveIconifySvg = async (id: string, options: IconifyResolveOptions): Promise<string> => {
  const parsed = parseIconifyId(id);
  if (!parsed) {
    throw new Error(`"${id}" is not an Iconify id. Use "prefix:name", for example "mdi:home".`);
  }
  const collection = loadCollection(parsed.prefix, options.workingPath);
  const local = collection ? renderFromCollection(collection, parsed.name) : null;
  if (local) return local;

  const cached = path.join(options.cacheDir, parsed.prefix, `${parsed.name}.svg`);
  if (fs.existsSync(cached)) return fs.readFile(cached, 'utf8');

  if (!options.allowFetch) {
    throw new Error(
      `Icon "${id}" is not in an installed Iconify package. Install @iconify-json/${parsed.prefix}, or allow fetching with assets.icons.iconify.fetch.`
    );
  }
  const url = `${options.apiUrl ?? 'https://api.iconify.design'}/${parsed.prefix}/${parsed.name}.svg`;
  const response = await fetch(url);
  const body = response.ok ? await response.text() : '';
  if (!body.trimStart().startsWith('<svg')) {
    throw new Error(`Could not fetch icon "${id}" from ${url} (HTTP ${response.status}).`);
  }
  await fs.ensureDir(path.dirname(cached));
  await fs.writeFile(cached, body);
  return body;
};
