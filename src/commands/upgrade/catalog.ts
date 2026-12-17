import path from 'path';
import { CommandModule } from 'yargs';
import { loadTypeScript, upgradeCatalog } from '../../upgrade';
import { Logger } from '../../utils/logger';
import { SharedArgs } from '../types';
import { getSharedOptions } from '../utils';

export interface UpgradeCatalogArgs extends SharedArgs {
  paths?: string[];
  check?: boolean;
}

const command: CommandModule<{}, UpgradeCatalogArgs> = {
  command: 'upgrade:catalog [paths..]',
  describe: 'Convert prerelease component and pattern declarations to catalog items',
  builder: (yargs) =>
    getSharedOptions(yargs)
      .positional('paths', {
        describe: 'Declaration files or directories to convert, relative to the working directory. Default: the working directory',
        type: 'string',
        array: true,
      })
      .option('check', {
        type: 'boolean',
        default: false,
        description: 'Write nothing; exit with code 1 if a declaration needs converting',
      }),
  handler: (args: UpgradeCatalogArgs) => {
    Logger.init({ debug: args.debug });
    const workingPath = process.env.HANDOFF_WORKING_PATH ? path.resolve(process.env.HANDOFF_WORKING_PATH) : process.cwd();
    const paths = (args.paths?.length ? args.paths : ['.']).map((p) => path.resolve(workingPath, p));
    const relative = (file: string) => path.relative(workingPath, file) || file;

    let ts;
    try {
      ts = loadTypeScript([workingPath, __dirname]);
    } catch (error) {
      Logger.error((error as Error).message);
      process.exitCode = 1;
      return;
    }
    const report = upgradeCatalog(ts, paths, { check: args.check });

    for (const file of report.converted) Logger.info(`${args.check ? 'Needs converting' : 'Converted'}: ${relative(file)}`);
    for (const { file, notes } of report.notes) {
      for (const note of notes) Logger.warn(`${relative(file)}: ${note}`);
    }
    for (const { file, reasons } of report.manual) {
      for (const reason of reasons) Logger.warn(`Convert by hand: ${relative(file)}, ${reason}`);
    }
    const verb = args.check ? 'need converting' : 'converted';
    Logger.info(
      `${report.converted.length} of ${report.scanned} declaration files ${verb}; ${report.manual.length} need converting by hand.`
    );
    if (report.manual.length || (args.check && report.converted.length)) process.exitCode = 1;
  },
};

export default command;
