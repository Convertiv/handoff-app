import { CommandModule } from 'yargs';
import { SharedArgs } from '../types';
import { createHandoff, getSharedOptions, logHeader, reportIgnoredScreenData, runBuildCommand } from '../utils';

export interface StartArgs extends SharedArgs {}

const command: CommandModule<{}, StartArgs> = {
  command: 'start',
  describe: 'Start the design system in development mode',
  builder: (yargs) => {
    return getSharedOptions(yargs);
  },
  handler: async (args: StartArgs) => {
    logHeader(args);
    const handoff = createHandoff(args);
    await reportIgnoredScreenData(handoff);
    await runBuildCommand(() => handoff.start());
  },
};

export default command;
