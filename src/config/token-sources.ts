import type { ConfigTokens, TokenSource } from '../types/config';
import { HandoffConfigError } from './errors';

const SUPPORTED_FORMATS: TokenSource['format'][] = ['dtcg'];

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.trim() !== '');

/**
 * Checks `tokens.sources` and returns it as a list. An absent setting is an empty list.
 * A malformed source is a `HandoffConfigError` that names the source by its position.
 */
export const resolveTokenSources = (tokens: ConfigTokens | undefined): TokenSource[] => {
  const sources = tokens?.sources;
  if (sources === undefined || sources === null) return [];
  if (!Array.isArray(sources)) {
    throw new HandoffConfigError('tokens.sources must be a list.');
  }
  return sources.map((source, index) => {
    const at = `tokens.sources[${index}]`;
    if (!source || typeof source !== 'object') {
      throw new HandoffConfigError(`${at} must be an object.`);
    }
    if (!SUPPORTED_FORMATS.includes(source.format)) {
      throw new HandoffConfigError(`${at}.format must be one of: ${SUPPORTED_FORMATS.join(', ')}.`);
    }
    if (!isStringList(source.include) || source.include.length === 0) {
      throw new HandoffConfigError(`${at}.include must be a non-empty list of glob patterns.`);
    }
    if (source.exclude !== undefined && !isStringList(source.exclude)) {
      throw new HandoffConfigError(`${at}.exclude must be a list of glob patterns.`);
    }
    if (source.brand !== undefined && (typeof source.brand !== 'string' || !/[a-z0-9]/i.test(source.brand))) {
      throw new HandoffConfigError(`${at}.brand must be a name with at least one letter or digit.`);
    }
    return { format: source.format, include: source.include, exclude: source.exclude, brand: source.brand?.trim() || undefined };
  });
};
