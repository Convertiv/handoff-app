/**
 * Reads Design Tokens Community Group (DTCG) JSON into the `localStyles` shape that a Figma `fetch`
 * writes to `tokens.json`. Pure: no file system, so it is unit-tested directly.
 */
import type { Types as CoreTypes } from 'handoff-core';

/** One parsed DTCG file and the source settings that apply to it. */
export interface DtcgDocument {
  /** The file's path, for messages. */
  file: string;
  /** The parsed JSON. */
  content: unknown;
  /** The brand of the source that selected the file. */
  brand?: string;
  /** The position of the source in `tokens.sources`. Aliases resolve inside their own source first. */
  sourceIndex: number;
}

/** A token found in a DTCG document, before aliases resolve. */
export interface DtcgToken {
  /** The token path, for example `['color', 'blue', '600']`. */
  path: string[];
  /** `$type`, inherited from the nearest group that sets it. */
  type?: string;
  value: unknown;
  description?: string;
  brand?: string;
  sourceIndex: number;
  file: string;
}

export type LocalStyles = Required<Pick<NonNullable<CoreTypes.IDocumentationObject['localStyles']>, 'color' | 'typography' | 'effect'>>;

export interface ConvertResult {
  localStyles: LocalStyles;
  /** Problems that skipped a token, such as an alias that does not resolve. */
  warnings: string[];
  /** Tokens of a type that has no foundation page (dimension, number, ...), by type. */
  skipped: Record<string, number>;
}

/** The prefix of every `id` this module writes. A merge uses it to replace earlier workspace tokens. */
export const WORKSPACE_TOKEN_ID_PREFIX = 'dtcg:';

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Collects every token (an object with `$value`) in a DTCG document, with `$type` inherited from its groups. */
export const collectTokens = (doc: DtcgDocument): DtcgToken[] => {
  const tokens: DtcgToken[] = [];
  const walk = (node: unknown, path: string[], inheritedType?: string) => {
    if (!isObject(node)) return;
    const type = typeof node.$type === 'string' ? node.$type : inheritedType;
    if ('$value' in node) {
      tokens.push({
        path,
        type,
        value: node.$value,
        description: typeof node.$description === 'string' ? node.$description : undefined,
        brand: doc.brand,
        sourceIndex: doc.sourceIndex,
        file: doc.file,
      });
      return;
    }
    for (const [key, child] of Object.entries(node)) {
      if (!key.startsWith('$')) walk(child, [...path, key], type);
    }
  };
  walk(doc.content, []);
  return tokens;
};

const ALIAS = /^\{([^{}]+)\}$/;

/**
 * Resolves `{group.token}` aliases in a token value, at any depth of a composite value.
 *
 * Lookup order for an alias: the token's own source, then sources without a brand (shared tokens),
 * then any other source in config order. So two brands can each define `semantic.primary`, and a
 * brand token that points at `{gray.500}` finds the shared gray.
 */
export const createAliasResolver = (tokens: DtcgToken[]) => {
  const bySource = new Map<number, Map<string, DtcgToken>>();
  const shared = new Map<string, DtcgToken>();
  const any = new Map<string, DtcgToken>();
  for (const token of tokens) {
    const key = token.path.join('.');
    if (!bySource.has(token.sourceIndex)) bySource.set(token.sourceIndex, new Map());
    const own = bySource.get(token.sourceIndex)!;
    if (!own.has(key)) own.set(key, token);
    if (!token.brand && !shared.has(key)) shared.set(key, token);
    if (!any.has(key)) any.set(key, token);
  }

  const find = (key: string, from: DtcgToken): DtcgToken | undefined =>
    bySource.get(from.sourceIndex)?.get(key) ?? shared.get(key) ?? any.get(key);

  const resolveValue = (value: unknown, from: DtcgToken, seen: string[]): unknown => {
    if (typeof value === 'string') {
      const match = ALIAS.exec(value.trim());
      if (!match) return value;
      const key = match[1].trim();
      if (seen.includes(key)) {
        throw new Error(`alias cycle ${[...seen, key].join(' -> ')}`);
      }
      const target = find(key, from);
      if (!target) throw new Error(`alias {${key}} does not resolve`);
      return resolveValue(target.value, target, [...seen, key]);
    }
    if (Array.isArray(value)) return value.map((entry) => resolveValue(entry, from, seen));
    if (isObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveValue(v, from, seen)]));
    }
    return value;
  };

  /** The resolved value, and the aliased token's `$type` when the token declares none. */
  return (token: DtcgToken): { value: unknown; type?: string } => {
    let type = token.type;
    if (!type && typeof token.value === 'string') {
      const match = ALIAS.exec(token.value.trim());
      const target = match ? find(match[1].trim(), token) : undefined;
      type = target?.type;
    }
    return { value: resolveValue(token.value, token, [token.path.join('.')]), type };
  };
};

/** Lowercase, letters, digits and hyphens: the same machine names the Figma extractor writes. */
export const toMachineName = (name: string): string =>
  name
    .trim()
    .toLowerCase()
    .replace(/[\s_/.]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

/** `primary-foreground` → `Primary Foreground`. */
export const toLabel = (segment: string): string =>
  segment
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');

interface NameParts {
  /** Display segments, brand first: the color breadcrumb. */
  groups: string[];
  group: string;
  subgroup: string | null;
  /** The display name inside its group (and subgroup). */
  name: string;
  /** Unique inside the group; used in CSS variable names. */
  machineName: string;
  /** The path below the group, joined with `/`, for typography names. */
  path: string[];
}

/**
 * Splits a token path the way the Figma extractor splits a style name (`Group/Subgroup/Name`).
 *
 * - A leading segment that repeats the token type (`color.blue.600`, `typography.heading.h1`) is
 *   dropped, unless it is the only segment left before the name.
 * - A brand becomes the first segment, so it is the group, and the token's own first segment is
 *   the subgroup.
 */
export const nameParts = (path: string[], type: string, brand?: string): NameParts => {
  let segments = [...path];
  const typeNames = [type.toLowerCase(), `${type.toLowerCase()}s`];
  if (segments.length > 2 && typeNames.includes(segments[0].toLowerCase())) {
    segments = segments.slice(1);
  }
  if (brand) segments = [brand, ...segments];

  if (segments.length === 1) {
    return {
      groups: [toLabel(segments[0])],
      group: '',
      subgroup: null,
      name: toLabel(segments[0]),
      machineName: toMachineName(segments[0]),
      path: segments,
    };
  }
  const [groupSegment, ...rest] = segments;
  const subgroup = rest.length > 1 ? rest[0] : null;
  const nameSegments = subgroup ? rest.slice(1) : rest;
  return {
    groups: segments.map(toLabel),
    group: toMachineName(groupSegment),
    subgroup: subgroup ? toMachineName(subgroup) : null,
    name: nameSegments.map(toLabel).join(' '),
    machineName: toMachineName(rest.join('-')),
    path: rest,
  };
};

/** A DTCG dimension (`"16px"`, `"1rem"`, `{ value, unit }`, or a bare number) in pixels. */
export const toPixels = (value: unknown, basePx = 16): number | undefined => {
  if (typeof value === 'number') return value;
  if (isObject(value) && typeof value.value === 'number') {
    const unit = typeof value.unit === 'string' ? value.unit : 'px';
    return unit === 'rem' || unit === 'em' ? value.value * basePx : value.value;
  }
  if (typeof value !== 'string') return undefined;
  const match = /^(-?[\d.]+)\s*(px|rem|em|%)?$/.exec(value.trim());
  if (!match) return undefined;
  const number = parseFloat(match[1]);
  if (match[2] === 'rem' || match[2] === 'em') return number * basePx;
  if (match[2] === '%') return (number / 100) * basePx;
  return number;
};

const FONT_WEIGHTS: Record<string, number> = {
  thin: 100,
  hairline: 100,
  'extra-light': 200,
  'ultra-light': 200,
  light: 300,
  normal: 400,
  regular: 400,
  book: 400,
  medium: 500,
  'semi-bold': 600,
  'demi-bold': 600,
  bold: 700,
  'extra-bold': 800,
  'ultra-bold': 800,
  black: 900,
  heavy: 900,
};

const toFontWeight = (value: unknown): number | string | undefined => {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return undefined;
  const numeric = Number(value);
  if (!Number.isNaN(numeric)) return numeric;
  return FONT_WEIGHTS[value.toLowerCase().replace(/[\s_]+/g, '-')] ?? value;
};

/** A DTCG color value as a CSS color. Accepts CSS strings and the object form (`{ colorSpace, components, alpha, hex }`). */
export const toCssColor = (value: unknown): string | undefined => {
  if (typeof value === 'string') return value.trim();
  if (!isObject(value)) return undefined;
  const alpha = typeof value.alpha === 'number' ? value.alpha : 1;
  if (typeof value.hex === 'string') {
    if (alpha >= 1) return value.hex;
    const alphaHex = Math.round(alpha * 255)
      .toString(16)
      .padStart(2, '0');
    return `${value.hex}${alphaHex}`;
  }
  if (Array.isArray(value.components) && typeof value.colorSpace === 'string') {
    const components = value.components.join(' ');
    const space = value.colorSpace;
    const alphaPart = alpha < 1 ? ` / ${alpha}` : '';
    if (['oklch', 'oklab', 'lab', 'lch', 'hsl', 'hwb'].includes(space)) return `${space}(${components}${alphaPart})`;
    return `color(${space} ${components}${alphaPart})`;
  }
  return undefined;
};

const toDimensionCss = (value: unknown): string => {
  if (typeof value === 'number') return `${value}px`;
  if (isObject(value) && typeof value.value === 'number') return `${value.value}${typeof value.unit === 'string' ? value.unit : 'px'}`;
  return String(value ?? 0);
};

/** One DTCG shadow layer as a CSS `box-shadow` layer. */
const toShadowLayer = (layer: unknown): { type: 'DROP_SHADOW' | 'INNER_SHADOW'; value: string } | undefined => {
  if (!isObject(layer)) return undefined;
  const color = toCssColor(layer.color) ?? 'rgba(0, 0, 0, 1)';
  const parts = [layer.offsetX, layer.offsetY, layer.blur, layer.spread].map(toDimensionCss);
  const inset = layer.inset === true;
  return { type: inset ? 'INNER_SHADOW' : 'DROP_SHADOW', value: `${inset ? 'inset ' : ''}${parts.join(' ')} ${color}` };
};

const toTypographyValues = (value: Record<string, unknown>) => {
  const fontSize = toPixels(value.fontSize) ?? 16;
  const lineHeightRaw = value.lineHeight;
  let lineHeightPx: number;
  if (typeof lineHeightRaw === 'number') lineHeightPx = lineHeightRaw * fontSize;
  else if (typeof lineHeightRaw === 'string' && /^-?[\d.]+$/.test(lineHeightRaw.trim()))
    lineHeightPx = parseFloat(lineHeightRaw) * fontSize;
  else if (typeof lineHeightRaw === 'string' && lineHeightRaw.trim().endsWith('%'))
    lineHeightPx = (parseFloat(lineHeightRaw) / 100) * fontSize;
  else lineHeightPx = toPixels(lineHeightRaw, fontSize) ?? 1.25 * fontSize;

  const letterSpacingRaw = value.letterSpacing;
  let letterSpacing = 0;
  if (typeof letterSpacingRaw === 'string' && /em$/.test(letterSpacingRaw.trim()) && !/rem$/.test(letterSpacingRaw.trim())) {
    letterSpacing = parseFloat(letterSpacingRaw) * fontSize;
  } else if (typeof letterSpacingRaw === 'string' && letterSpacingRaw.trim().endsWith('%')) {
    letterSpacing = (parseFloat(letterSpacingRaw) / 100) * fontSize;
  } else {
    letterSpacing = toPixels(letterSpacingRaw) ?? 0;
  }

  const fontFamily = Array.isArray(value.fontFamily) ? String(value.fontFamily[0] ?? '') : String(value.fontFamily ?? '');
  const round = (n: number) => Math.round(n * 1000) / 1000;
  return {
    fontSize: round(fontSize),
    fontFamily,
    fontWeight: toFontWeight(value.fontWeight) ?? 400,
    lineHeight: `${round(lineHeightPx)}px`,
    lineHeightPx: Math.round(lineHeightPx),
    lineHeightPct: Math.round((lineHeightPx / fontSize) * 100),
    letterSpacing: `${round(letterSpacing)}`,
    ...(typeof value.textDecoration === 'string' ? { textDecoration: value.textDecoration.toUpperCase() } : {}),
    ...(typeof value.textCase === 'string' ? { textCase: value.textCase.toUpperCase() } : {}),
  };
};

const tokenId = (token: DtcgToken) => `${WORKSPACE_TOKEN_ID_PREFIX}${token.brand ? `${token.brand}/` : ''}${token.path.join('.')}`;

/**
 * Converts parsed DTCG documents to `localStyles`. Colors, typography and shadows become
 * `color`, `typography` and `effect` entries; other types are counted in `skipped`. Within one
 * conversion, a later token with the same reference replaces an earlier one.
 */
export const convertDtcg = (documents: DtcgDocument[]): ConvertResult => {
  const tokens = documents.flatMap(collectTokens);
  const resolve = createAliasResolver(tokens);
  const warnings: string[] = [];
  const skipped: Record<string, number> = {};
  const color = new Map<string, CoreTypes.IColorObject>();
  const typography = new Map<string, CoreTypes.ITypographyObject>();
  const effect = new Map<string, CoreTypes.IEffectObject>();

  for (const token of tokens) {
    const where = `${token.path.join('.')} (${token.file})`;
    let resolved: { value: unknown; type?: string };
    try {
      resolved = resolve(token);
    } catch (error) {
      warnings.push(`${where}: ${(error as Error).message}`);
      continue;
    }
    const type = resolved.type ?? 'unknown';

    if (type === 'color') {
      const value = toCssColor(resolved.value);
      if (!value) {
        warnings.push(`${where}: unsupported color value`);
        continue;
      }
      const parts = nameParts(token.path, 'color', token.brand);
      const reference = `color-${parts.group}-${parts.machineName}`;
      color.set(reference, {
        id: tokenId(token),
        name: parts.name,
        machineName: parts.machineName,
        value,
        blend: null,
        group: parts.group,
        subgroup: parts.subgroup,
        groups: parts.groups,
        sass: `$color-${parts.group}-${parts.machineName}`,
        reference,
      });
    } else if (type === 'typography') {
      if (!isObject(resolved.value)) {
        warnings.push(`${where}: typography value must be an object`);
        continue;
      }
      const parts = nameParts(token.path, 'typography', token.brand);
      const reference = `typography-${parts.group}-${parts.machineName}`;
      typography.set(reference, {
        id: tokenId(token),
        reference,
        name: parts.group ? [parts.groups[0], ...parts.path.map(toLabel)].join('/') : parts.name,
        machine_name: parts.machineName,
        group: parts.group,
        values: toTypographyValues(resolved.value),
      });
    } else if (type === 'shadow') {
      const layers = (Array.isArray(resolved.value) ? resolved.value : [resolved.value]).map(toShadowLayer);
      if (layers.some((layer) => !layer)) {
        warnings.push(`${where}: unsupported shadow value`);
        continue;
      }
      const parts = nameParts(token.path, 'shadow', token.brand);
      const reference = `effect-${parts.group}-${parts.machineName}`;
      effect.set(reference, {
        id: tokenId(token),
        reference,
        name: parts.name,
        machineName: parts.machineName,
        group: parts.group,
        effects: layers as CoreTypes.IEffectObject['effects'],
      });
    } else {
      skipped[type] = (skipped[type] ?? 0) + 1;
    }
  }

  return {
    localStyles: { color: [...color.values()], typography: [...typography.values()], effect: [...effect.values()] },
    warnings,
    skipped,
  };
};
