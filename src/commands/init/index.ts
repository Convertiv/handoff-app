import { CommandModule } from 'yargs';
import create, { CreateAnswers } from '../../cli/create';

export interface InitArgs {
  name?: string;
  yes?: boolean;
  blank?: boolean;
  language?: 'typescript' | 'javascript';
  vercel?: 'registry' | 'static' | 'none';
}

const command: CommandModule<{}, InitArgs> = {
  command: 'init',
  describe: 'Initialize a new Handoff project with interactive wizard',
  builder: (yargs) => {
    return yargs
      .option('name', { type: 'string', describe: 'Project name, also the directory to create' })
      .option('yes', { alias: 'y', type: 'boolean', describe: 'Ask nothing; take the default for every answer not given (needs --name)' })
      .option('blank', { type: 'boolean', describe: 'Create a blank project without the sample component' })
      .option('language', { choices: ['typescript', 'javascript'] as const, describe: 'Language of the config and declarations' })
      .option('vercel', { choices: ['registry', 'static', 'none'] as const, describe: 'Deployment that vercel.json builds, or none' });
  },
  handler: async (args) => {
    const answers: CreateAnswers = { name: args.name, yes: args.yes, blank: args.blank, language: args.language, vercel: args.vercel };
    await create(answers);
  },
};

export default command;
