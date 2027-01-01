import fs from 'fs-extra';
import path from 'path';

export const getPackageVersion = (): string => fs.readJsonSync(path.resolve(__dirname, '../../package.json')).version;
