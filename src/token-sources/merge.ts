/**
 * Merges workspace tokens into a documentation object (the `tokens.json` shape). Pure.
 */
import type { Types as CoreTypes } from 'handoff-core';
import { LocalStyles, WORKSPACE_TOKEN_ID_PREFIX } from './dtcg';

type Entry = { id: string; reference: string };

/**
 * Drops entries that an earlier merge wrote (their `id` starts with `dtcg:`), drops entries whose
 * `reference` a workspace token takes, and appends the workspace tokens. Running it twice with the
 * same input gives the same result, and a token removed from the workspace files leaves the document.
 */
const mergeEntries = <T extends Entry>(base: T[] | undefined, local: T[]): T[] => {
  const taken = new Set(local.map((entry) => entry.reference));
  const kept = (base ?? []).filter((entry) => !String(entry.id).startsWith(WORKSPACE_TOKEN_ID_PREFIX) && !taken.has(entry.reference));
  return [...kept, ...local];
};

/** The reference map the Figma extractor writes beside the styles. */
export const buildDesignMap = (styles: LocalStyles): CoreTypes.IDesignMap => {
  const toMap = (entries: { id: string; reference: string; group: string; name: string }[], type: string): CoreTypes.INodeStyleMap =>
    Object.fromEntries(entries.map((entry) => [entry.id, { reference: entry.reference, type, group: entry.group, name: entry.name }]));
  return {
    colors: toMap(styles.color, 'color'),
    effects: toMap(styles.effect, 'effect'),
    typography: toMap(styles.typography, 'typography'),
  };
};

/**
 * Returns `base` with the workspace tokens merged into `localStyles`. Components and assets pass
 * through; when `base` is absent they are empty, as after a Figma file with none.
 */
export const mergeWorkspaceTokens = (
  base: CoreTypes.IDocumentationObject | undefined,
  local: LocalStyles
): CoreTypes.IDocumentationObject => {
  const localStyles: LocalStyles = {
    color: mergeEntries(base?.localStyles?.color, local.color),
    typography: mergeEntries(base?.localStyles?.typography, local.typography),
    effect: mergeEntries(base?.localStyles?.effect, local.effect),
  };
  return {
    ...base,
    localStyles: { ...localStyles, $map: buildDesignMap(localStyles) },
    components: base?.components ?? {},
    assets: base?.assets ?? { icons: [], logos: [] },
  };
};
