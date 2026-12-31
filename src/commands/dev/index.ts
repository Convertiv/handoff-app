import { CommandModule } from 'yargs';
import { SharedArgs } from '../types';
import { createHandoff, getSharedOptions, logHeader, runBuildCommand } from '../utils';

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
    await runBuildCommand(() => handoff.dev());
  },
};

export default command;
