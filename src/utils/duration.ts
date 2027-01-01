/** e.g. "1 preview", "3 previews" */
export const formatCount = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** e.g. "badge", "badge and hero", "badge, hero, pricing and 4 others" */
export const formatNames = (names: string[], limit = 3): string => {
  const shown = names.length > limit + 1 ? [...names.slice(0, limit), `${names.length - limit} others`] : names;
  return shown.length < 2 ? (shown[0] ?? '') : `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
};

/** Human-readable duration for CLI build logs (ms under 1s, seconds with 1 decimal otherwise). */
export const formatDurationMs = (elapsedMs: number): string =>
  elapsedMs < 1000 ? `${Math.round(elapsedMs)}ms` : `${(elapsedMs / 1000).toFixed(1)}s`;
