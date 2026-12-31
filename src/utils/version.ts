import fs from 'fs-extra';
import path from 'path';

/** The version of the installed `handoff-app` package. */
export const getPackageVersion = (): string => fs.readJsonSync(path.resolve(__dirname, '../../package.json')).version;
