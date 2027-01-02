import { execFile } from 'child_process';
import fs from 'fs-extra';
import path from 'path';
import { promisify } from 'util';

const HANDOFF_DIRECTORY = '.handoff';

/** Everything is ignored unless it is named here, so a new local file can never be committed by accident. */
const IGNORE_RULES = `# Written by Handoff. Commit this file and data/. Everything else here is local.
*
!.gitignore
!data/
!data/**
`;

/** Entries that Handoff cannot rebuild: screen documents, the saved logins, and the ignore rules. */
const KEPT_ENTRIES = new Set(['.gitignore', 'data', 'cli-auth.json']);

export const getHandoffDirectory = (workingPath: string): string => path.resolve(workingPath, HANDOFF_DIRECTORY);

/**
 * Creates `<workingPath>/.handoff` and its ignore rules. Call it before any write below the directory:
 * without the rules, Git would pick up the saved logins and the cache. An existing file is left as it is.
 */
export const ensureHandoffDirectory = (workingPath: string): void => {
  const directory = getHandoffDirectory(workingPath);
  fs.ensureDirSync(directory);
  try {
    fs.writeFileSync(path.join(directory, '.gitignore'), IGNORE_RULES, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
};

/** Removes what Handoff can rebuild from `.handoff`, and returns the removed paths. */
export const cleanHandoffDirectory = async (workingPath: string): Promise<string[]> => {
  const directory = getHandoffDirectory(workingPath);
  if (!(await fs.pathExists(directory))) return [];
  const removed = (await fs.readdir(directory)).filter((name) => !KEPT_ENTRIES.has(name)).map((name) => path.join(directory, name));
  await Promise.all(removed.map((entry) => fs.remove(entry)));
  return removed;
};

/**
 * The Git rule that ignores the screen data, as `<file>:<line>:<pattern>`, or `null`. A rule for the whole
 * `.handoff` directory overrides the rules inside it. Without Git or a repository there is nothing to report.
 */
export const findDataIgnoreRule = async (workingPath: string): Promise<string | null> => {
  try {
    const probe = path.posix.join(HANDOFF_DIRECTORY, 'data', 'document.json');
    const { stdout } = await promisify(execFile)('git', ['check-ignore', '-v', probe], { cwd: workingPath });
    const rule = stdout.split('\t')[0].trim();
    // Git also reports the rule that un-ignores a path.
    return rule && !/:\d+:!/.test(rule) ? rule : null;
  } catch {
    return null;
  }
};
