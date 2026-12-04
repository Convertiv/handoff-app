import fs from 'fs';
import path from 'path';
import type * as TS from 'typescript';
import { convertDeclaration } from './catalog';

export { convertDeclaration, exportNameFor } from './catalog';
export type { ConvertOptions, ConvertResult } from './catalog';

/** A declaration file: `<name>.handoff.ts`, `.tsx`, `.js`, `.jsx`, `.cjs` or `.mjs`. */
const DECLARATION_FILE = /\.handoff\.(ts|tsx|js|jsx|cjs|mjs)$/;

/** Directories a scan never enters: dependencies, build output, and Handoff's own state. */
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git', '.handoff', '.next', 'dist', 'out', 'exported']);

/**
 * The declaration files under each path. A file path is taken as it is, whatever its name. A
 * directory is searched for declaration files.
 */
export const findDeclarationFiles = (paths: string[]): string[] => {
  const files = new Set<string>();
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) walk(full);
      } else if (entry.isFile() && DECLARATION_FILE.test(entry.name)) {
        files.add(full);
      }
    }
  };
  for (const target of paths) {
    const stat = fs.statSync(target);
    if (stat.isDirectory()) walk(target);
    else files.add(target);
  }
  return [...files].sort();
};

/** The TypeScript compiler of the workspace. It is a peer dependency, so it may be missing. */
export const loadTypeScript = (searchPaths: string[]): typeof TS => {
  let resolved: string;
  try {
    resolved = require.resolve('typescript', { paths: searchPaths });
  } catch {
    throw new Error('upgrade:catalog needs the typescript package. Install it in the project: npm install --save-dev typescript');
  }
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require(resolved);
};

export interface CatalogUpgradeReport {
  /** Files converted, or that `check` found to need converting. */
  converted: string[];
  /** Files that need a conversion by hand, with the reasons. They are not changed. */
  manual: { file: string; reasons: string[] }[];
  /** What to check by hand in converted files. */
  notes: { file: string; notes: string[] }[];
  /** Files scanned. */
  scanned: number;
}

/**
 * Convert the declaration files under `paths`. With `check`, write nothing. A composition that
 * references a preview whose key became a different export name, such as `default` -> `Default`,
 * follows the rename when both declarations are converted in the same run.
 */
export const upgradeCatalog = (ts: typeof TS, paths: string[], options: { check?: boolean } = {}): CatalogUpgradeReport => {
  const report: CatalogUpgradeReport = { converted: [], manual: [], notes: [], scanned: 0 };
  const files = findDeclarationFiles(paths);
  const sources = new Map(files.map((file) => [file, fs.readFileSync(file, 'utf8')]));
  const results = new Map(files.map((file) => [file, convertDeclaration(ts, sources.get(file)!, file)]));

  // An item without a literal id takes the name of its directory, as the loader does.
  const previewRenames = new Map<string, Record<string, string>>();
  for (const [file, result] of results) {
    if (result.status === 'converted' && Object.keys(result.previewRenames).length) {
      previewRenames.set(result.id ?? path.basename(path.dirname(file)), result.previewRenames);
    }
  }
  if (previewRenames.size) {
    for (const [file, result] of results) {
      if (result.status === 'converted' && result.kind === 'pattern') {
        results.set(file, convertDeclaration(ts, sources.get(file)!, file, { previewRenames }));
      }
    }
  }

  for (const [file, result] of results) {
    report.scanned++;
    if (result.status === 'current') continue;
    if (result.status === 'manual') {
      report.manual.push({ file, reasons: result.reasons });
      continue;
    }
    report.converted.push(file);
    if (result.notes.length) report.notes.push({ file, notes: result.notes });
    if (!options.check) fs.writeFileSync(file, result.output);
  }
  return report;
};
