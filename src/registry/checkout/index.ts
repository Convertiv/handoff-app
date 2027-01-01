/**
 * Connected-workspace checkout orchestration.
 *
 * `checkout <components|patterns> <id>` reads a normalized registry record and its registry-safe
 * source files from the connected registry through the shared registry client, then writes them
 * into the local workspace in standard authoring form. The local **declaration is synthesized
 * locally** in the configured `runtime.workspace.declarationFormat` — declarations are never read
 * from the registry (they are workspace-only). Identity is matched by stable `id`, so a checked-out
 * entity maps to the correct logical component/pattern and can be re-authored and re-published. A
 * new entity goes to the directory it was published from (`sourceDir`).
 *
 * Available only from a connected workspace (`runtime.mode: workspace` + a configured
 * `registryConnection`). Overwriting existing local files is explicit: a `--force` flag or an
 * interactive confirmation.
 */

import * as p from '@clack/prompts';
import chalk from 'chalk';
import fs from 'fs-extra';
import { transformSync } from 'esbuild';
import { startCase } from 'lodash';
import path from 'path';
import { orderPreviews } from '../../catalog/previews';
import { validateCatalogItem } from '../../catalog/define';
import {
  entryKeyFor,
  moduleFor,
  isRendererKind,
  isSourceFormat,
  RENDERERS,
  SOURCE_FORMATS,
  type ComponentSource,
  type RendererKind,
  type SourceFormat,
} from '../../catalog/renderers';
import { isComponentDirectory, resolveComponentDeclaration } from '../../config/runtime';
import Handoff from '../../index';
import type { DeclarationFormat } from '../../types/config';
import { formatCount } from '../../utils/duration';
import { Logger } from '../../utils/logger';
import { arePathsEqual } from '../../utils/path';
import { createRegistryClient, type RegistryClient, RegistryClientError } from '../client';
import { loginCommandHint, resolveAuthenticatedRegistryConnection, unusedLoginNote } from '../connection';
import { describeFailedItems, logItemFailures } from '../failures';
import { isSafePathSegment, isSafeRelativePath, isWorkspaceRelativePath, resolvePathWithin } from '../path';
import { quoteIds, selectIds, splitCatalogIds } from '../selection';
import type { CheckoutPayload, TransferEntityKind, TransferFile } from '../transfer';
import { describePlannedWrites, logCheckoutHeading, logCheckoutSummary } from './report';

/** A connected-workspace configuration or precondition failure surfaced to the CLI. */
export class CheckoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckoutError';
  }
}

/** Default authoring format synthesized when no existing file or configured preference applies. */
const DEFAULT_DECLARATION_FORMAT: DeclarationFormat = 'ts';

const PAGES_DIR = 'pages';

/** Source-file extensions stripped to form a module specifier for a React component import. */
const COMPONENT_EXTENSION = /\.(tsx|jsx|ts|js|cjs|mjs)$/i;

/**
 * Ensure the workspace is a connected workspace able to checkout: workspace runtime mode (a registry
 * host has no local workspace to write into) and a resolved registry URL + access token. Throws an
 * actionable {@link CheckoutError} naming the exact misconfiguration.
 */
export const resolveConnectionOrThrow = async (handoff: Handoff) => {
  const mode = handoff.config?.runtime?.mode ?? 'workspace';
  if (mode !== 'workspace') {
    throw new CheckoutError(
      `checkout is only available from a connected workspace (runtime.mode: "workspace"); this project is "${mode}". ` +
        'A registry host stores and serves entities; it has no local workspace to check them out into.'
    );
  }

  const connection = await resolveAuthenticatedRegistryConnection(handoff.config, handoff.workingPath, handoff.getProfile());
  if (!connection.url) {
    throw new CheckoutError(
      `No registry is configured. Run \`${loginCommandHint(connection)}\`, set runtime.registryConnection.url, ` +
        `or set the "${connection.urlEnv}" environment variable to the base URL of the registry to check out from.`
    );
  }
  if (!connection.accessToken) {
    throw new CheckoutError(
      `No registry access token is configured. Run \`${loginCommandHint(connection)}\`, or set the ` +
        `"${connection.accessTokenEnv}" environment variable to a user-issued token for CI.${unusedLoginNote(connection)}`
    );
  }
  return connection;
};

/** Map a registry client error to an actionable checkout message. */
const describeFetchFailure = (error: RegistryClientError, kind: TransferEntityKind, id: string, registryUrl: string): string => {
  switch (error.code) {
    case 'not_found':
      return `No ${kind} "${id}" exists in the registry at ${registryUrl}.`;
    case 'runtime_mode_conflict':
      return `The registry at ${registryUrl} is not running in registry mode, so it cannot serve a checkout: ${error.message}`;
    case 'unauthorized':
      return `The registry rejected the access token (401). Run \`handoff-app login --url ${registryUrl}\` again, or replace the user-issued CI token.`;
    case 'forbidden':
      return `The registry token does not have permission to check out this content (403). Authorize a token with registry:read access.`;
    default:
      return error.message;
  }
};

/** `dir` is a `catalog.include` entry, or a direct child of a collection entry. */
const isInCatalog = (handoff: Handoff, dir: string): boolean =>
  (handoff.config?.catalog?.include ?? []).some((entry) => {
    const included = path.resolve(handoff.workingPath, entry);
    return arePathsEqual(included, dir) || (!isComponentDirectory(included) && arePathsEqual(included, path.dirname(dir)));
  });

/** A locally declared entity keeps its directory. A new one goes to the directory it was published from. */
const resolveTargetDir = async (
  handoff: Handoff,
  kind: TransferEntityKind,
  id: string,
  sourceDir: string | undefined
): Promise<{ dir: string; isInCatalog: boolean }> => {
  const store = kind === 'component' ? handoff.store.components : handoff.store.patterns;
  const existing = await store.get(id);
  const existingDir = (existing as { path?: string } | null)?.path;
  if (existingDir) {
    return { dir: existingDir, isInCatalog: true };
  }

  if (!isWorkspaceRelativePath(sourceDir)) {
    throw new CheckoutError(`The registry has no valid source directory for ${kind} "${id}". Republish it, then check it out again.`);
  }
  const dir = path.resolve(handoff.workingPath, sourceDir);
  return { dir, isInCatalog: isInCatalog(handoff, dir) };
};

/** `--force` fails here: it skips overwrite prompts, not approval of a location the registry chose. */
const confirmLocation = async (handoff: Handoff, kind: TransferEntityKind, id: string, dir: string): Promise<boolean> => {
  const relative = path.relative(handoff.workingPath, dir) || '.';
  if (handoff.force) {
    const parent = path.dirname(relative);
    throw new CheckoutError(
      // Names the parent directory, so that items placed side by side share one message.
      `The registry places it in ${parent}, which is outside catalog.include. ` +
        `Add "${parent}" to catalog.include, or run checkout without --force to accept the location.`
    );
  }
  const proceed = await p.confirm({
    message: `The registry places ${kind} "${id}" at ${relative}, which is outside catalog.include. Write it there?`,
    initialValue: false,
  });
  return !p.isCancel(proceed) && proceed === true;
};

/** Read the extension of an existing local declaration in `dir`, if any maps to a known format. */
const existingDeclarationFormat = (dir: string): DeclarationFormat | undefined => {
  if (!fs.existsSync(dir)) {
    return undefined;
  }
  const declaration = resolveComponentDeclaration(dir, path.basename(dir));
  if (!declaration) {
    return undefined;
  }
  const ext = path.extname(declaration.fileName).slice(1).toLowerCase();
  return (['ts', 'js', 'cjs'] as const).includes(ext as DeclarationFormat) ? (ext as DeclarationFormat) : undefined;
};

/**
 * Resolve the declaration format: an existing local declaration's extension wins, else the
 * configured `runtime.workspace.declarationFormat`, else {@link DEFAULT_DECLARATION_FORMAT}.
 */
const resolveDeclarationFormat = (handoff: Handoff, dir: string): DeclarationFormat => {
  const configured = handoff.config?.runtime?.workspace?.declarationFormat;
  return existingDeclarationFormat(dir) ?? configured ?? DEFAULT_DECLARATION_FORMAT;
};

/** The declaration filename to write: reuse an existing local declaration, else `<id>.handoff.<format>`. */
const resolveDeclarationFileName = (dir: string, id: string, format: DeclarationFormat): string => {
  if (fs.existsSync(dir)) {
    const existing = resolveComponentDeclaration(dir, path.basename(dir));
    if (existing) {
      return existing.fileName;
    }
  }
  return `${id}.handoff.${format}`;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Supporting entry keys kept verbatim regardless of renderer. */
const SUPPORTING_ENTRY_KEYS = ['js', 'scss', 'schema', 'templates'] as const;

const asString = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
const asStringArray = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === 'string') ? (value as string[]) : undefined;

/**
 * Normalization mirrors React `component` and CSF `story` entries into `template`. Checkout omits these duplicates
 * and preserves supporting entries (`js`/`scss`/`schema`/`templates`).
 */
const buildEntries = (
  entries: unknown,
  source: Partial<ComponentSource>,
  options: { includePrimary?: boolean } = {}
): Record<string, unknown> | undefined => {
  if (!isPlainObject(entries)) {
    return undefined;
  }
  const result: Record<string, unknown> = {};

  // A catalog item names its implementation through `implementation`, so re-emitting the primary
  // entry key would state the same fact twice.
  const primaryKey = entryKeyFor(source.renderer, source.sourceFormat);
  if (options.includePrimary !== false) {
    if (primaryKey && typeof entries[primaryKey] === 'string') {
      result[primaryKey] = entries[primaryKey];
    }
  }

  for (const key of SUPPORTING_ENTRY_KEYS) {
    if (entries[key] !== undefined) {
      result[key] = entries[key];
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
};

/**
 * Rebuild the authored preview map from the stored previews, keeping only
 * authored fields (`title`, `args`) and dropping build-derived ones (rendered `url`, `usage`,
 * `sourcePreview`). Catalog normalization maps authored `args` to `values`, so the stored record
 * carries `values`; checkout re-emits it as `args` to match the authoring convention (the form
 * `make`/`scaffold` generate). Both rebuild identically.
 */
const buildPreviews = (previews: unknown): Record<string, unknown> | undefined => {
  if (!isPlainObject(previews)) {
    return undefined;
  }
  const result: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(previews)) {
    if (!isPlainObject(raw)) {
      continue;
    }
    const preview: Record<string, unknown> = {};
    if (typeof raw.title === 'string') preview.title = raw.title;
    const args = raw.values;
    if (args !== undefined) preview.args = args;
    result[key] = preview;
  }
  return Object.keys(result).length > 0 ? result : undefined;
};

/**
 * Synthesize an authored component declaration from the normalized
 * record. Only authored fields are kept; registry-/build-derived data (`path`, `image`,
 * `properties`/docgen, rendered preview URLs, `internalPatternPreviews`, `validations`, `variant`,
 * review `metadata`) is dropped so the local build regenerates it. `name` carries the record title
 * (the authored contract uses `name`; normalization maps it back to `title`); `shouldDo`/
 * `shouldNotDo` are emitted in their camelCase authored form.
 */
const buildComponentDeclaration = (item: Record<string, unknown>): Record<string, unknown> => {
  const declaration: Record<string, unknown> = {};
  const id = asString(item.id);
  if (id) declaration.id = id;
  declaration.name = asString(item.title) ?? asString(item.name) ?? id ?? '';

  const description = asString(item.description);
  if (description) declaration.description = description;
  const group = asString(item.group);
  if (group) declaration.group = group;
  const type = asString(item.type);
  if (type) declaration.type = type;
  const source = {
    renderer: item.renderer as ComponentSource['renderer'],
    sourceFormat: item.sourceFormat as ComponentSource['sourceFormat'],
  };
  if (source.renderer) declaration.renderer = source.renderer;
  if (source.sourceFormat) declaration.sourceFormat = source.sourceFormat;
  const componentExport = asString(item.componentExport);
  if (componentExport) declaration.componentExport = componentExport;
  const entries = buildEntries(item.entries, source);
  if (entries) declaration.entries = entries;

  const previews = buildPreviews(
    isPlainObject(item.previews) ? orderPreviews(item.previews, asStringArray(item.previewOrder) ?? []) : undefined
  );
  if (previews) declaration.previews = previews;

  const categories = asStringArray(item.categories);
  if (categories) declaration.categories = categories;
  const tags = asStringArray(item.tags);
  if (tags) declaration.tags = tags;

  const shouldDo = asStringArray(item.should_do);
  if (shouldDo) declaration.shouldDo = shouldDo;
  const shouldNotDo = asStringArray(item.should_not_do);
  if (shouldNotDo) declaration.shouldNotDo = shouldNotDo;

  const figma = asString(item.figma);
  if (figma) declaration.figma = figma;
  const figmaComponentId = asString(item.figmaComponentId);
  if (figmaComponentId) declaration.figmaComponentId = figmaComponentId;
  if (isPlainObject(item.page)) declaration.page = item.page;
  if (isPlainObject(item.options)) declaration.options = item.options;

  return declaration;
};

/**
 * Rebuild the authored pattern component refs from the stored entries,
 * keeping only `id`/`preview`/`args` and dropping build-time resolution fields (`resolvedPreview`,
 * `resolved`, `unresolvedReason`).
 */
const buildPatternComponents = (components: unknown): Record<string, unknown>[] => {
  if (!Array.isArray(components)) {
    return [];
  }
  return components.filter(isPlainObject).map((entry) => {
    const ref: Record<string, unknown> = {};
    const id = asString(entry.id);
    if (id) ref.id = id;
    const preview = asString(entry.preview);
    if (preview) ref.preview = preview;
    if (isPlainObject(entry.args)) ref.args = entry.args;
    return ref;
  });
};

/**
 * Synthesize an authored pattern declaration from the normalized
 * record. Only the authored fields (`id`, `name`, `description`, `group`, `tags`, `components`) are
 * kept; derived fields (`path`, rendered `url`, review `metadata`) are dropped.
 */
const buildPatternDeclaration = (item: Record<string, unknown>): Record<string, unknown> => {
  const declaration: Record<string, unknown> = {};
  const id = asString(item.id);
  if (id) declaration.id = id;
  declaration.name = asString(item.title) ?? asString(item.name) ?? id ?? '';

  const description = asString(item.description);
  if (description) declaration.description = description;
  const group = asString(item.group);
  if (group) declaration.group = group;
  const tags = asStringArray(item.tags);
  if (tags) declaration.tags = tags;

  declaration.components = buildPatternComponents(item.components);
  return declaration;
};

/** Drop a key from an object without mutating it. */
const omit = (object: Record<string, unknown>, key: string): Record<string, unknown> => {
  const { [key]: _removed, ...rest } = object;
  return rest;
};

const omitSource = (object: Record<string, unknown>): Record<string, unknown> => omit(omit(object, 'renderer'), 'sourceFormat');

/** Turn a relative entry path into a module specifier (extension stripped, `./`-prefixed). */
const toImportSpecifier = (entryPath: string): string => {
  const withoutExt = entryPath.replace(COMPONENT_EXTENSION, '').split(path.sep).join('/');
  return withoutExt.startsWith('.') ? withoutExt : `./${withoutExt}`;
};

/**
 * Turn a relative entry path into a `./`-prefixed file path. Unlike a module specifier this keeps
 * the extension, because `fromCSF('./Card.stories.tsx')` and a `.hbs` implementation name files.
 */
const toFilePath = (entryPath: string): string => {
  const normalized = entryPath.split(path.sep).join('/');
  return normalized.startsWith('.') ? normalized : `./${normalized}`;
};

/** Derive a safe PascalCase identifier for the imported component, from the file name without its extension. */
const toComponentIdentifier = (entryPath: string, fallback: string): string => {
  const base = path.basename(entryPath, path.extname(entryPath));
  const pascal = (base || fallback)
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('');
  return /^[A-Za-z_$]/.test(pascal) ? pascal : `Component${pascal}`;
};

/** Keys matching this are emitted unquoted in JS/TS object literals; others are single-quoted. */
const JS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** A value emitted verbatim into a literal, such as an imported identifier or a `fromCSF(...)` call. */
class RawExpression {
  constructor(public readonly code: string) {}
}

/** Serialize a string as a single-quoted JS literal (repo style), escaping safely. */
const singleQuote = (value: string): string => {
  let out = "'";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (char === '\\') out += '\\\\';
    else if (char === "'") out += "\\'";
    else if (char === '\n') out += '\\n';
    else if (char === '\r') out += '\\r';
    else if (char === '\t') out += '\\t';
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += char;
  }
  return `${out}'`;
};

/**
 * Serialize a value as a JS/TS object literal mirroring `JSON.stringify(value, null, 2)` formatting,
 * except identifier-safe object keys are emitted unquoted (`id: 'button'` rather than
 * `"id": "button"`) and strings are single-quoted to match the repo's authoring style. `undefined`
 * entries are dropped.
 */
const toJsLiteral = (value: unknown, indentLevel = 0): string => {
  const pad = '  '.repeat(indentLevel);
  const padInner = '  '.repeat(indentLevel + 1);

  if (value instanceof RawExpression) {
    return value.code;
  }
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'string') {
    return singleQuote(value);
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '[]';
    }
    const items = value.map((item) => `${padInner}${toJsLiteral(item, indentLevel + 1)}`);
    return `[\n${items.join(',\n')}\n${pad}]`;
  }

  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined);
  if (entries.length === 0) {
    return '{}';
  }
  const lines = entries.map(([key, v]) => {
    const renderedKey = JS_IDENTIFIER.test(key) ? key : singleQuote(key);
    return `${padInner}${renderedKey}: ${toJsLiteral(v, indentLevel + 1)}`;
  });
  return `{\n${lines.join(',\n')}\n${pad}}`;
};

/**
 * Re-shape stored previews for the catalog API: the display title becomes `name`, and is omitted
 * when it matches what `startCase` derives from the export name.
 */
const toCatalogPreviews = (previews: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
  if (!previews) return undefined;
  const result: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(previews)) {
    if (!isPlainObject(raw)) continue;
    const preview: Record<string, unknown> = {};
    const title = asString(raw.title);
    if (title && title !== startCase(key)) preview.name = title;
    if (raw.args !== undefined) preview.args = raw.args;
    result[key] = preview;
  }
  return result;
};

const previewKeysAreIdentifiers = (previews: Record<string, unknown> | undefined): boolean =>
  !previews || Object.keys(previews).every((key) => JS_IDENTIFIER.test(key));

const withImplementation = (item: Record<string, unknown>, implementation: unknown): Record<string, unknown> => {
  const ordered: Record<string, unknown> = {};
  const placed = new Set(['implementation']);

  for (const key of ['id', 'name', 'description', 'group']) {
    if (item[key] !== undefined) {
      ordered[key] = item[key];
      placed.add(key);
    }
  }
  ordered.implementation = implementation;

  for (const [key, value] of Object.entries(item)) {
    if (!placed.has(key)) ordered[key] = value;
  }
  return ordered;
};

const buildImplementationImport = (
  declaration: Record<string, unknown>,
  componentEntry: string,
  format: DeclarationFormat
): { statement: string; identifier: string } => {
  const specifier = toImportSpecifier(componentEntry);
  const exportName = asString(declaration.componentExport);
  const identifier = exportName ?? toComponentIdentifier(componentEntry, asString(declaration.id) ?? 'Component');

  if (format === 'ts') {
    const clause = exportName ? `{ ${exportName} }` : identifier;
    return { statement: `import ${clause} from '${specifier}';`, identifier };
  }

  const accessor = exportName ? `.${exportName}` : '.default';
  return { statement: `const ${identifier} = require('${specifier}')${accessor};`, identifier };
};

const buildPreviewExports = (previews: Record<string, unknown> | undefined, format: DeclarationFormat, previewType?: string): string => {
  if (!previews || Object.keys(previews).length === 0) {
    return '';
  }

  const statements = Object.entries(previews).map(([key, preview]) => {
    const literal = toJsLiteral(preview);
    return format === 'ts'
      ? `export const ${key} = ${literal}${previewType ? ` satisfies ${previewType}` : ''};`
      : `exports.${key} = ${literal};`;
  });

  return `\n${statements.join('\n\n')}\n`;
};

const renderCatalogDeclaration = (options: {
  format: DeclarationFormat;
  entryPoint: string;
  imports: string[];
  named: string[];
  item: Record<string, unknown>;
  previews?: Record<string, unknown>;
}): string => {
  const { format, entryPoint, imports, named, item, previews } = options;
  const literal = toJsLiteral(item);
  const hasPreviews = !!previews && Object.keys(previews).length > 0;

  if (format === 'ts') {
    const typeImport = hasPreviews ? [...named, 'type Preview'] : named;
    const head = [`import { ${typeImport.join(', ')} } from '${entryPoint}';`, ...imports].join('\n');

    if (!hasPreviews) {
      return `${head}\n\nexport default defineCatalogItem(${literal});\n`;
    }

    return (
      `${head}\n\nconst item = defineCatalogItem(${literal});\n\nexport default item;\n\n` +
      `type ItemPreview = Preview<typeof item>;\n${buildPreviewExports(previews, format, 'ItemPreview')}`
    );
  }

  const head = [`const { ${named.join(', ')} } = require('${entryPoint}');`, ...imports].join('\n');
  return `${head}\n\nexports.default = defineCatalogItem(${literal});\n${buildPreviewExports(previews, format)}`;
};

type ImplementationContext = {
  declaration: Record<string, unknown>;
  /** The implementation file, from the entry key the renderer or format owns. */
  entry: string;
  format: DeclarationFormat;
  previews: Record<string, unknown> | undefined;
};

type ImplementationDeclaration = {
  entryPoint: string;
  imports: string[];
  named: string[];
  implementation: unknown;
  previews?: Record<string, unknown>;
};

/**
 * How each source format authors its implementation. A source format claims an item before its
 * renderer, because a CSF item is also a React item. The map is exhaustive, so a new format fails to
 * compile until checkout can write its declaration.
 */
const FORMAT_DECLARATIONS: Record<SourceFormat, (context: ImplementationContext) => ImplementationDeclaration> = {
  // The story file owns the previews, so the declaration carries none.
  csf: ({ entry }) => ({
    entryPoint: moduleFor('react'),
    imports: [],
    named: ['defineCatalogItem', 'fromCSF'],
    implementation: new RawExpression(`fromCSF('${toFilePath(entry)}')`),
  }),
};

/** Writes the implementation the way `RENDERERS[renderer].checkoutImplementation` says. */
const rendererDeclaration = (renderer: RendererKind, context: ImplementationContext): ImplementationDeclaration => {
  const { declaration, entry, format, previews } = context;
  const form = RENDERERS[renderer].checkoutImplementation;
  const imports = form === 'import' || (form === 'named-import' && !!asString(declaration.componentExport));
  const base = { entryPoint: RENDERERS[renderer].module, named: ['defineCatalogItem'], previews: toCatalogPreviews(previews) };
  if (!imports) return { ...base, imports: [], implementation: toFilePath(entry) };

  const { statement, identifier } = buildImplementationImport(declaration, entry, format);
  return { ...base, imports: [statement], implementation: new RawExpression(identifier) };
};

/** Emit only catalog declarations, with previews as named exports. */
const renderComponentDeclaration = (declaration: Record<string, unknown>, format: DeclarationFormat): string => {
  const source = {
    renderer: declaration.renderer as ComponentSource['renderer'],
    sourceFormat: declaration.sourceFormat as ComponentSource['sourceFormat'],
  };
  const { renderer, sourceFormat } = source;
  const previews = isPlainObject(declaration.previews) ? declaration.previews : undefined;
  const entries = isPlainObject(declaration.entries) ? declaration.entries : undefined;

  if (
    !isRendererKind(renderer) ||
    (sourceFormat !== undefined && (!isSourceFormat(sourceFormat) || !SOURCE_FORMATS[sourceFormat].renderers.includes(renderer)))
  ) {
    throw new CheckoutError(`Catalog item "${declaration.id}" has invalid renderer/source-format metadata. Rebuild and republish it.`);
  }
  if (!previewKeysAreIdentifiers(previews) && sourceFormat !== 'csf') {
    throw new CheckoutError(
      `Catalog item "${declaration.id}" has preview names that cannot be exported. Rename them and update composition references before publishing.`
    );
  }
  const item = omit(omit(omitSource(declaration), 'previews'), 'componentExport');
  const supportingEntries = buildEntries(declaration.entries, source, { includePrimary: false });
  if (supportingEntries) item.entries = supportingEntries;
  else delete item.entries;

  const entry = entries ? asString(entries[entryKeyFor(renderer, sourceFormat)]) : undefined;
  if (!entry) {
    throw new CheckoutError(`Catalog item "${declaration.id}" has no valid implementation source. Rebuild and republish it.`);
  }

  const context = { declaration, entry, format, previews };
  const { implementation, ...parts } = sourceFormat ? FORMAT_DECLARATIONS[sourceFormat](context) : rendererDeclaration(renderer, context);
  return renderCatalogDeclaration({ format, ...parts, item: withImplementation(item, implementation) });
};

/** Synthesize the composition declaration file via `defineCatalogItem`. */
const renderPatternDeclaration = (declaration: Record<string, unknown>, format: DeclarationFormat): string => {
  const { components, ...rest } = declaration;
  const item: Record<string, unknown> = {
    ...rest,
    composition: (Array.isArray(components) ? components : []).map((ref) => {
      const { id, ...refRest } = ref as Record<string, unknown>;
      return { ref: id, ...refRest };
    }),
  };

  validateCatalogItem(item);
  return renderCatalogDeclaration({ format, entryPoint: 'handoff-app/pattern', imports: [], named: ['defineCatalogItem'], item });
};

/** Synthesize the declaration file contents for an entity, faithful to its renderer/kind contract. */
const synthesizeDeclaration = (kind: TransferEntityKind, item: Record<string, unknown>, format: DeclarationFormat): string => {
  const declaration =
    kind === 'component'
      ? renderComponentDeclaration(buildComponentDeclaration(item), format)
      : renderPatternDeclaration(buildPatternDeclaration(item), format);
  try {
    transformSync(declaration, { loader: format === 'ts' ? 'ts' : 'js', logLevel: 'silent' });
  } catch {
    throw new CheckoutError(
      `Catalog item "${item.id}" cannot be exported as ${format}. Use valid, distinct preview and component export names, then republish.`
    );
  }
  return declaration;
};

/**
 * Confirm overwriting any local files the checkout would replace. Returns `true` to proceed. With
 * `--force` (or when nothing would be overwritten) it proceeds without prompting; otherwise it asks
 * for explicit confirmation and treats a cancel/decline as an abort.
 */
const confirmOverwrite = async (handoff: Handoff, id: string, conflicts: string[]): Promise<boolean> => {
  if (conflicts.length === 0 || handoff.force) {
    return true;
  }
  const relative = conflicts.map((file) => `  ${path.relative(handoff.workingPath, file)}`).join('\n');
  const proceed = await p.confirm({
    message: `Overwrite ${formatCount(conflicts.length, 'local file')} of ${id}?\n${relative}`,
    initialValue: false,
  });
  return !p.isCancel(proceed) && proceed === true;
};

/** Write a registry source file at its relative path under the target directory. */
const writeSourceFile = async (targetDir: string, file: TransferFile): Promise<string> => {
  const absolutePath = resolvePathWithin(targetDir, file.path);
  if (!absolutePath) {
    throw new CheckoutError(`Registry returned an unsafe source file path "${file.path}".`);
  }
  await fs.ensureDir(path.dirname(absolutePath));
  await fs.writeFile(absolutePath, file.content, 'utf8');
  return absolutePath;
};

type CheckoutResult = {
  /** Where the item was written, or would be on a dry run, relative to the working directory. */
  destination: string;
  isCancelled?: boolean;
  /** Set on a dry run only. One line per file. */
  plannedWrites?: string[];
  /** The build does not load the item, because its directory is not in `catalog.include`. */
  isOutsideCatalog?: boolean;
};

/**
 * Checkout a page: write its single verbatim `.md` (transfer path `<id>.md`) back under
 * `<workingPath>/pages/`. Unlike components/patterns there is no declaration to synthesize — the
 * markdown file is itself the authored source — so the page round-trips byte-for-byte.
 */
const checkoutPage = async (handoff: Handoff, id: string, payload: CheckoutPayload): Promise<CheckoutResult> => {
  const pagesRoot = path.resolve(handoff.workingPath, PAGES_DIR);
  const targets = payload.files.map((file) => {
    const target = resolvePathWithin(pagesRoot, file.path);
    if (!target) {
      throw new CheckoutError(`Registry returned an unsafe page source path "${file.path}".`);
    }
    return target;
  });
  const conflicts = targets.filter((file) => fs.existsSync(file));
  const destination = targets.map((target) => path.relative(handoff.workingPath, target)).join(', ');
  // After the conflict check, so that a dry run covers the same checks as a real checkout.
  if (handoff.dryRun) return { destination, plannedWrites: describePlannedWrites(handoff, targets, conflicts) };
  if (!(await confirmOverwrite(handoff, id, conflicts))) return { destination, isCancelled: true };
  for (const file of payload.files) {
    await writeSourceFile(pagesRoot, file);
  }
  return { destination };
};

/**
 * Checkout one entity through an already-resolved client: precondition checks → fetch the normalized
 * record + source files → resolve the local target → explicit-overwrite guard → write source files
 * and synthesize the local declaration. Shared by the single-id and bulk entry points so both behave
 * identically. Throws {@link CheckoutError} with actionable messaging on any precondition or fetch
 * failure.
 */
const checkoutSingle = async (
  handoff: Handoff,
  kind: TransferEntityKind,
  id: string,
  client: RegistryClient,
  registryUrl: string
): Promise<CheckoutResult> => {
  const validId = kind === 'page' ? isSafeRelativePath(id) : isSafePathSegment(id);
  if (!validId) {
    throw new CheckoutError(`Cannot check out ${kind} with unsafe id "${id}".`);
  }

  let payload: CheckoutPayload;
  try {
    payload = await client.checkout(kind, id);
  } catch (error) {
    if (error instanceof RegistryClientError) {
      throw new CheckoutError(describeFetchFailure(error, kind, id, registryUrl));
    }
    throw error;
  }

  if (kind === 'page') {
    return checkoutPage(handoff, id, payload);
  }

  const target = await resolveTargetDir(handoff, kind, id, payload.sourceDir);
  const targetDir = target.dir;
  const relativeDir = path.relative(handoff.workingPath, targetDir) || '.';
  const result: CheckoutResult = { destination: relativeDir, isOutsideCatalog: !target.isInCatalog };
  const format = resolveDeclarationFormat(handoff, targetDir);
  const declarationFileName = resolveDeclarationFileName(targetDir, id, format);
  const declarationPath = path.join(targetDir, declarationFileName);

  // Compute everything that would be written, then gate overwrite of any pre-existing file.
  const sourceTargets = payload.files.map((file) => {
    const absolutePath = resolvePathWithin(targetDir, file.path);
    if (!absolutePath) {
      throw new CheckoutError(`Registry returned an unsafe source file path "${file.path}".`);
    }
    return { file, absolutePath };
  });
  const declaration = synthesizeDeclaration(kind, payload.item, format);
  const plannedWrites = [...sourceTargets.map((entry) => entry.absolutePath), declarationPath];
  const conflicts = plannedWrites.filter((file) => fs.existsSync(file));
  // After the conflict check, so that a dry run covers the same checks as a real checkout.
  if (handoff.dryRun) return { ...result, plannedWrites: describePlannedWrites(handoff, plannedWrites, conflicts) };
  if (!target.isInCatalog && !(await confirmLocation(handoff, kind, id, targetDir))) return { ...result, isCancelled: true };
  if (!(await confirmOverwrite(handoff, id, conflicts))) return { ...result, isCancelled: true };

  await fs.ensureDir(targetDir);
  for (const { file } of sourceTargets) {
    await writeSourceFile(targetDir, file);
  }
  await fs.writeFile(declarationPath, declaration, 'utf8');
  return result;
};

const warnOutsideCatalog = (results: CheckoutResult[]): void => {
  const directories = results.filter((result) => result.isOutsideCatalog && !result.isCancelled).map((result) => result.destination);
  if (directories.length === 0) return;
  Logger.warn(['Add to catalog.include, or the build does not load:', ...directories].join('\n'));
};

/**
 * Checkout a single component, pattern, or page from the connected registry into this workspace.
 * Overwriting existing local files requires `--force` or an interactive confirmation.
 */
export const checkoutEntity = async (handoff: Handoff, kind: TransferEntityKind, id: string): Promise<void> => {
  const connection = await resolveConnectionOrThrow(handoff);
  const client = createRegistryClient({ baseUrl: connection.url, accessToken: connection.accessToken });
  const result = await checkoutSingle(handoff, kind, id, client, connection.url);
  if (result.isCancelled) {
    Logger.warn('Checkout cancelled. No files were written.');
    return;
  }
  if (result.plannedWrites) {
    Logger.success(`${id} would be checked out\n${result.plannedWrites.join('\n')}`);
  } else {
    Logger.success(`Checked out ${id} to ${result.destination}`);
  }
  warnOutsideCatalog([result]);
};

/** List the ids the registry publishes for one kind, naming the registry in a listing failure. */
const listPublishedIds = async (kind: TransferEntityKind, client: RegistryClient, registryUrl: string): Promise<string[]> => {
  try {
    const summaries = await client.listEntities(kind);
    return summaries.map((summary) => summary.id);
  } catch (error) {
    if (error instanceof RegistryClientError) {
      throw new CheckoutError(`Could not list ${kind}s from the registry at ${registryUrl}: ${error.message}`);
    }
    throw error;
  }
};

/**
 * Check out the given ids of one kind. The caller selects the ids, because a
 * catalog run resolves them across both entity lanes before any of them is written.
 *
 * A per-entity failure is collected and never aborts the rest. Failures are reported here, and their
 * ids are returned so the caller raises one error for the whole run.
 */
const checkoutSelected = async (
  handoff: Handoff,
  kind: TransferEntityKind,
  targets: string[],
  client: RegistryClient,
  registryUrl: string
): Promise<string[]> => {
  const idWidth = Math.max(0, ...targets.map((id) => id.length));
  const results: CheckoutResult[] = [];
  const failures = new Map<string, string>();

  logCheckoutHeading(handoff, kind, registryUrl);
  for (const [index, id] of targets.entries()) {
    const isLast = index === targets.length - 1;
    try {
      const result = await checkoutSingle(handoff, kind, id, client, registryUrl);
      results.push(result);
      Logger.listItem(`${id.padEnd(idWidth)}  ${chalk.gray(result.isCancelled ? 'cancelled' : result.destination)}`, {
        status: result.isCancelled ? 'warning' : 'success',
        isLast,
        details: result.plannedWrites,
      });
    } catch (error) {
      failures.set(id, error instanceof Error ? error.message : String(error));
      Logger.listItem(id, { status: 'error', isLast });
    }
  }

  warnOutsideCatalog(results);
  logItemFailures(failures);
  const cancelledCount = results.filter((result) => result.isCancelled).length;
  logCheckoutSummary(handoff, results.length - cancelledCount, kind, cancelledCount);
  return [...failures.keys()];
};

/**
 * Checkout every published component, pattern, or page of the kind into this workspace. Enumerates
 * the registry's published ids, then checks each out through the shared client. A per-entity failure
 * is collected and never aborts the rest; the run throws at the end if any entity failed. Overwrite
 * prompting is per entity (skipped under `--force`).
 */
export const checkoutEntities = async (handoff: Handoff, kind: TransferEntityKind, ids?: string[]): Promise<void> => {
  const connection = await resolveConnectionOrThrow(handoff);
  const client = createRegistryClient({ baseUrl: connection.url, accessToken: connection.accessToken });

  const published = await listPublishedIds(kind, client, connection.url);
  const { selected: targets, unknown } = selectIds(published, ids);
  if (unknown.length > 0) {
    throw new CheckoutError(
      `No ${kind} named ${quoteIds(unknown)} is published in the registry. ` + `Published ${kind}s: ${published.join(', ') || '(none)'}.`
    );
  }

  if (targets.length === 0) {
    Logger.log(`No ${kind}s to check out`);
    return;
  }

  const failed = await checkoutSelected(handoff, kind, targets, client, connection.url);
  if (failed.length > 0) throw new CheckoutError(describeFailedItems(failed, kind, 'check out'));
};

/** The entity lanes a catalog run visits, in dependency order: a pattern composes components. */
const CATALOG_LANES = ['component', 'pattern'] as const;

/**
 * Checkout published catalog items into this workspace: every one, or only `ids` when given. An item
 * was published as a component or as a pattern depending on its declaration, so the lane is looked up
 * in the registry and the caller never names one.
 *
 * A failing lane is reported and never aborts the other. The run throws at the end if any item
 * failed.
 */
export const checkoutCatalog = async (handoff: Handoff, ids?: string[]): Promise<void> => {
  const connection = await resolveConnectionOrThrow(handoff);
  const client = createRegistryClient({ baseUrl: connection.url, accessToken: connection.accessToken });

  const available = {
    component: await listPublishedIds('component', client, connection.url),
    pattern: await listPublishedIds('pattern', client, connection.url),
  };

  let lanes: { kind: TransferEntityKind; targets: string[] }[];
  if (ids) {
    const split = splitCatalogIds(ids, available);
    if (split.ambiguous.length > 0) {
      throw new CheckoutError(
        `${quoteIds(split.ambiguous)} is published both as a component and as a pattern. Ask the registry owner to fix the id.`
      );
    }
    if (split.unknown.length > 0) {
      const publishedIds = [...available.component, ...available.pattern];
      throw new CheckoutError(
        `No catalog item named ${quoteIds(split.unknown)} is published in the registry. ` +
          `Published catalog items: ${publishedIds.join(', ') || '(none)'}.`
      );
    }
    lanes = CATALOG_LANES.map((kind) => ({ kind, targets: split.lanes[kind] }));
  } else {
    lanes = CATALOG_LANES.map((kind) => ({ kind, targets: available[kind] }));
  }

  const selected = lanes.filter((lane) => lane.targets.length > 0);
  if (selected.length === 0) {
    Logger.log('No catalog items to check out');
    return;
  }

  const failed: string[] = [];
  for (const lane of selected) {
    failed.push(...(await checkoutSelected(handoff, lane.kind, lane.targets, client, connection.url)));
  }
  if (failed.length > 0) throw new CheckoutError(describeFailedItems(failed, 'catalog item', 'check out'));
};
