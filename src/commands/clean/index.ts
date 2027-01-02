import fs from 'fs-extra';
import path from 'path';
import { CommandModule } from 'yargs';
import { getAppPath } from '../../app-builder/paths';
import { cleanHandoffDirectory } from '../../utils/handoff-directory';
import { Logger } from '../../utils/logger';
import { SharedArgs } from '../types';
import { createHandoff, getSharedOptions } from '../utils';

/** `handoff-app clean` removes the caches and the staged app. It keeps screen data and saved logins. */
const command: CommandModule<{}, SharedArgs> = {
  command: 'clean',
  describe: 'Remove the build cache and the staged app; keeps screen data and saved logins',
  builder: (yargs) => getSharedOptions(yargs),
  handler: async (args: SharedArgs) => {
    const handoff = createHandoff(args);
    const removed = await cleanHandoffDirectory(handoff.workingPath);

    const appPath = getAppPath(handoff);
    if (await fs.pathExists(appPath)) {
      await fs.remove(appPath);
      removed.push(appPath);
    }

    if (!removed.length) {
      Logger.info('Nothing to clean.');
      return;
    }
    Logger.success(`Removed ${removed.map((entry) => path.relative(handoff.workingPath, entry)).join(', ')}.`);
  },
};

export default command;
