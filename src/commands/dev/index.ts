import { CommandModule } from 'yargs';
import { SharedArgs } from '../types';
import { createHandoff, getSharedOptions, logHeader, reportIgnoredScreenData, runBuildCommand } from '../utils';

export interface DevArgs extends SharedArgs {}

const command: CommandModule<{}, DevArgs> = {
  command: 'dev',
  describe: 'Start the design system in development mode',
  builder: (yargs) => {
    return getSharedOptions(yargs);
  },
  handler: async (args: DevArgs) => {
    logHeader(args);
    const handoff = createHandoff(args);
    await reportIgnoredScreenData(handoff);
    await runBuildCommand(() => handoff.dev());
  },
};

export default command;
