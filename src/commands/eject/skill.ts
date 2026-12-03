import chalk from 'chalk';
import fs from 'fs-extra';
import path from 'path';
import { CommandModule } from 'yargs';

export interface EjectSkillArgs {
  dir?: string;
}

/** Where agent skills live by convention. Claude Code reads `.claude/skills`; other agents read `.agents/skills`. */
const DEFAULT_DIR = '.claude/skills';

const command: CommandModule<{}, EjectSkillArgs> = {
  command: 'eject:skill',
  describe: 'Copy the Handoff agent skill into this repository',
  builder: (yargs) =>
    yargs.option('dir', {
      type: 'string',
      describe: `Skills directory, relative to the current directory (default: ${DEFAULT_DIR})`,
    }),
  handler: async (args: EjectSkillArgs) => {
    const source = path.resolve(__dirname, '../../../skills/handoff');
    if (!fs.existsSync(source)) {
      console.error(chalk.red(`The skill was not found at ${source}. This may indicate a packaging issue.`));
      process.exit(1);
    }
    const destination = path.resolve(process.cwd(), args.dir ?? DEFAULT_DIR, 'handoff');
    await fs.copy(source, destination, { overwrite: true });
    console.log(`${chalk.green('Wrote')} ${path.relative(process.cwd(), destination) || '.'}`);
    console.log('Ask your coding agent to use the handoff skill, or point it at SKILL.md in that directory.');
  },
};

export default command;
