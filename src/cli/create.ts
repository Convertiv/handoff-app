import * as p from '@clack/prompts';
import chalk from 'chalk';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Get the current handoff-app version from package.json
 */
const getVersion = (): string => {
  try {
    const packageJsonPath = path.resolve(__dirname, '../../package.json');
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    return packageJson.version || 'unknown';
  } catch {
    return 'unknown';
  }
};

interface CreateOptions {
  projectName: string;
  figmaProjectId: string;
  figmaAccessToken: string;
  languagePreference: 'typescript' | 'javascript';
  includeExamples: boolean;
  includeVercel: boolean;
  vercelBuildCommand: string;
  handoffVersion: string;
  [key: string]: string | boolean; // Allow dynamic access for template replacement
}

class CreateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CreateError';
  }
}

/**
 * Check if directory exists
 */
const directoryExists = (dirPath: string): boolean => {
  try {
    return fs.existsSync(dirPath);
  } catch {
    return false;
  }
};

/**
 * Create directory recursively
 */
const createDirectory = (dirPath: string): void => {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
  } catch (error) {
    throw new CreateError(`Failed to create directory: ${error}`);
  }
};

interface TemplateConfig {
  source: string;
  destination: string;
  isExample?: boolean; // Flag to indicate if this is an example file
}

/**
 * Get mandatory templates based on whether examples are included
 * Uses different handoff config templates for blank vs. with-examples projects
 */
const getMandatoryTemplates = (
  includeExamples: boolean,
  languagePreference: 'typescript' | 'javascript',
  includeVercel: boolean
): TemplateConfig[] => {
  const configFormat = languagePreference;
  const configTemplateBaseName = includeExamples ? 'handoff.config.with-examples' : 'handoff.config';
  const configTemplateSource = `${configTemplateBaseName}.${configFormat === 'typescript' ? 'ts' : 'js'}.tpl`;
  const configDestination = `handoff.config.${configFormat === 'typescript' ? 'ts' : 'js'}`;

  const templates: TemplateConfig[] = [
    { source: 'package.json.tpl', destination: 'package.json' },
    {
      source: configTemplateSource,
      destination: configDestination,
    },
    { source: 'gitignore.tpl', destination: '.gitignore' },
    { source: 'env.tpl', destination: '.env' },
    { source: 'README.md.tpl', destination: 'README.md' },
    { source: 'AGENTS.md.tpl', destination: 'AGENTS.md' },
  ];

  if (languagePreference === 'typescript') {
    templates.push({ source: 'tsconfig.json.tpl', destination: 'tsconfig.json' });
  }

  if (includeVercel) {
    templates.push({ source: 'vercel.json.tpl', destination: 'vercel.json' });
  }

  return templates;
};

const getExampleTemplates = (languagePreference: 'typescript' | 'javascript'): TemplateConfig[] => {
  const declarationSuffix = languagePreference === 'typescript' ? 'ts' : 'js';
  const declarationFile = `components/button/button.react.handoff.${declarationSuffix}.tpl`;
  const componentFile = languagePreference === 'typescript' ? 'components/button/Button.tsx.tpl' : 'components/button/Button.jsx.tpl';

  return [
    {
      source: declarationFile,
      destination: `components/button/button.handoff.${languagePreference === 'typescript' ? 'ts' : 'js'}`,
      isExample: true,
    },
    {
      source: componentFile,
      destination: `components/button/Button.${languagePreference === 'typescript' ? 'tsx' : 'jsx'}`,
      isExample: true,
    },
  ];
};

/**
 * Render a template string by replacing placeholders with values
 */
const renderTemplate = (content: string, data: CreateOptions): string => {
  return content.replace(/\{\{(\w+)\}\}/g, (_, key) => {
    if (!(key in data)) {
      console.warn(chalk.yellow(`Warning: Unknown template placeholder '{{${key}}}'`));
    }
    const value = data[key];
    return typeof value === 'string' ? value : '';
  });
};

/**
 * The version the project installs: the one running `init`, so `npx handoff-app@next init` gives a
 * project on the same release its templates were written for. A local or unknown build falls back
 * to `latest`.
 */
const getInstallSpecifier = (version: string): string => (/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version) ? version : 'latest');

const getDependenciesToInstall = (options: CreateOptions): { dependencies: string[]; devDependencies: string[] } => {
  const dependencies = [`handoff-app@${getInstallSpecifier(options.handoffVersion)}`];
  const devDependencies: string[] = [];

  if (options.includeExamples) {
    dependencies.push('react', 'react-dom');
    if (options.languagePreference === 'typescript') {
      devDependencies.push('@types/react', '@types/react-dom');
    }
  }

  return { dependencies, devDependencies };
};

/**
 * Execute npm install for required dependencies.
 */
const installDependencies = async (projectPath: string, options: CreateOptions): Promise<void> => {
  const { dependencies, devDependencies } = getDependenciesToInstall(options);
  const spinner = p.spinner();
  spinner.start('Installing dependencies...');

  return new Promise((resolve, reject) => {
    const installCommand = devDependencies.length
      ? `npm install --save-prefix="^" ${dependencies.join(' ')} && npm install --save-dev --save-prefix="^" ${devDependencies.join(' ')}`
      : `npm install --save-prefix="^" ${dependencies.join(' ')}`;

    const npmProcess = spawn(installCommand, {
      cwd: projectPath,
      stdio: 'pipe',
      shell: true,
    });

    let stderr = '';

    npmProcess.stderr?.on('data', (data) => {
      stderr += data.toString();
    });

    npmProcess.on('close', (code) => {
      if (code === 0) {
        spinner.stop('Dependencies installed successfully');
        resolve();
      } else {
        spinner.stop('Failed to install dependencies');
        reject(new CreateError(`npm install failed: ${stderr}`));
      }
    });

    npmProcess.on('error', (error) => {
      spinner.stop('Failed to install dependencies');
      reject(new CreateError(`Failed to run npm install: ${error.message}`));
    });
  });
};

/**
 * Validate project name
 */
const validateProjectName = (name: string): boolean => {
  const validNameRegex = /^[a-zA-Z0-9-_]+$/;
  return validNameRegex.test(name) && name.length > 0;
};

/**
 * Answers given on the command line. With `yes`, every question left unanswered takes its default
 * and nothing is asked, so a script or a coding agent can run `init`.
 */
export interface CreateAnswers {
  name?: string;
  yes?: boolean;
  blank?: boolean;
  language?: 'typescript' | 'javascript';
  vercel?: 'registry' | 'static' | 'none';
}

/** Ask with a prompt, or take the given or default answer when running unattended. */
const ask = async <T>(given: T | undefined, unattended: boolean, fallback: T, prompt: () => Promise<T | symbol>): Promise<T | symbol> => {
  if (given !== undefined) return given;
  if (unattended) return fallback;
  return prompt();
};

/**
 * Main create function
 */
const create = async (answers: CreateAnswers = {}): Promise<void> => {
  const version = getVersion();
  const unattended = Boolean(answers.yes);
  p.intro(chalk.bgCyan.black(` Handoff App Creator (v${version}) `));

  try {
    if (unattended && !answers.name) {
      throw new CreateError('--yes needs --name <project-name>.');
    }
    if (answers.name !== undefined && !validateProjectName(answers.name)) {
      throw new CreateError('Invalid project name. Use only letters, numbers, hyphens, and underscores.');
    }

    // Get project name
    const projectName =
      answers.name ??
      (await p.text({
        message: 'Enter project name:',
        placeholder: 'my-handoff-project',
        validate: (value) => {
          if (!value.trim()) return 'Project name is required';
          if (!validateProjectName(value)) {
            return 'Invalid project name. Use only letters, numbers, hyphens, and underscores.';
          }
        },
      }));

    if (p.isCancel(projectName)) {
      p.cancel('Project creation cancelled.');
      process.exit(0);
    }

    const projectPath = path.resolve(process.cwd(), projectName as string);

    // Check if directory exists
    if (directoryExists(projectPath) && unattended) {
      throw new CreateError(`Directory "${projectName}" already exists. Choose another name, or remove it first.`);
    }

    if (directoryExists(projectPath)) {
      const overwrite = await p.confirm({
        message: `Directory "${projectName}" already exists. Do you want to overwrite it?`,
        initialValue: false,
      });

      if (p.isCancel(overwrite) || !overwrite) {
        p.cancel('Project creation cancelled.');
        process.exit(0);
      }

      // Remove existing directory
      p.log.info('Removing existing directory...');
      fs.rmSync(projectPath, { recursive: true, force: true });
    }

    // Create project directory
    p.log.info('Creating project directory...');
    createDirectory(projectPath);

    // Ask if user wants a blank project or one with examples
    p.log.step(chalk.blue('Project Configuration'));
    const projectType = await ask<string>(
      answers.blank === undefined ? undefined : answers.blank ? 'blank' : 'with-examples',
      unattended,
      'with-examples',
      () =>
        p.select({
          message: 'What type of project would you like to create?',
          options: [
            { value: 'with-examples', label: 'Project with sample components', hint: 'Includes example components to get started' },
            { value: 'blank', label: 'Blank project', hint: 'Only mandatory files, no examples' },
          ],
          initialValue: 'with-examples',
        })
    );

    if (p.isCancel(projectType)) {
      p.cancel('Project creation cancelled.');
      process.exit(0);
    }

    const includeExamples = projectType === 'with-examples';

    const languagePreferenceSelection = await ask<string>(answers.language, unattended, 'typescript', () =>
      p.select({
        message: 'Preferred project language (declarations, examples, and handoff.config)?',
        options: [
          { value: 'typescript', label: 'TypeScript', hint: 'Uses .handoff.ts and handoff.config.ts' },
          { value: 'javascript', label: 'JavaScript', hint: 'Uses .handoff.js and handoff.config.js' },
        ],
        initialValue: 'typescript',
      })
    );

    if (p.isCancel(languagePreferenceSelection)) {
      p.cancel('Project creation cancelled.');
      process.exit(0);
    }

    const languagePreference = languagePreferenceSelection as 'typescript' | 'javascript';

    const includeVercelSelection = await ask<boolean>(
      answers.vercel === undefined ? undefined : answers.vercel !== 'none',
      unattended,
      true,
      () =>
        p.confirm({
          message: 'Add a Vercel deployment config (vercel.json)?',
          initialValue: true,
        })
    );

    if (p.isCancel(includeVercelSelection)) {
      p.cancel('Project creation cancelled.');
      process.exit(0);
    }

    const includeVercel = includeVercelSelection as boolean;

    // When a Vercel config is scaffolded, choose which deployment its build command produces. Both
    // package to `.vercel/output`; they differ in what is served. Registry is the recommended,
    // pre-selected option; static stays available as the simplest deploy.
    let vercelBuildCommand = 'npm run build -- --target registry --package vercel';
    if (includeVercel) {
      const vercelDeploymentSelection = await ask<string>(
        answers.vercel === 'none' ? undefined : answers.vercel,
        unattended,
        'registry',
        () =>
          p.select({
            message: 'Which deployment should Vercel build?',
            options: [
              {
                value: 'registry',
                label: 'Registry (dynamic)',
                hint: 'Live, database-backed app (needs a Postgres DATABASE_URL). The more capable, actively evolving option — recommended for a shared design system.',
              },
              {
                value: 'static',
                label: 'Static site',
                hint: 'Prebuilt snapshot served as plain files. The simplest to deploy and run.',
              },
            ],
            initialValue: 'registry',
          })
      );

      if (p.isCancel(vercelDeploymentSelection)) {
        p.cancel('Project creation cancelled.');
        process.exit(0);
      }

      vercelBuildCommand =
        vercelDeploymentSelection === 'registry'
          ? 'npm run build -- --target registry --package vercel'
          : 'npm run build -- --target static --package vercel';
    }

    // Get Figma project ID
    p.log.step(chalk.blue('Figma Configuration'));
    // Unattended runs skip Figma; the credentials go in `.env` later.
    const figmaProjectId = await ask<string>(undefined, unattended, '', () =>
      p.text({
        message: 'Enter Figma project ID:',
        placeholder: 'Optional - can be configured later',
      })
    );

    if (p.isCancel(figmaProjectId)) {
      p.cancel('Project creation cancelled.');
      process.exit(0);
    }

    // Get Figma access token
    let figmaAccessToken: string | boolean | symbol = '';

    if (figmaProjectId) {
      figmaAccessToken = await p.password({
        message: 'Enter Figma developer access token:',
      });

      if (p.isCancel(figmaAccessToken)) {
        p.cancel('Project creation cancelled.');
        process.exit(0);
      }
    }

    const options: CreateOptions = {
      projectName: projectName as string,
      figmaProjectId: ((figmaProjectId as string) || '').trim(),
      figmaAccessToken: ((figmaAccessToken as string) || '').trim(),
      languagePreference,
      includeExamples,
      includeVercel,
      vercelBuildCommand,
      handoffVersion: version,
    };

    // Create files
    const spinner = p.spinner();
    spinner.start('Creating project files...');

    const templateDir = path.resolve(__dirname, '../../templates/default');

    if (!fs.existsSync(templateDir)) {
      throw new CreateError(`Template directory not found at ${templateDir}. This may indicate a packaging issue.`);
    }

    // Combine mandatory templates with example templates based on user choice
    const templates = [
      ...getMandatoryTemplates(includeExamples, languagePreference, includeVercel),
      ...(includeExamples ? getExampleTemplates(languagePreference) : []),
    ];

    try {
      for (const template of templates) {
        const templatePath = path.join(templateDir, template.source);
        const destinationPath = path.join(projectPath, template.destination);

        try {
          const content = fs.readFileSync(templatePath, 'utf8');
          const rendered = renderTemplate(content, options);
          fs.mkdirSync(path.dirname(destinationPath), { recursive: true });
          fs.writeFileSync(destinationPath, rendered);
        } catch (err) {
          throw new CreateError(`Failed to create file ${template.destination}: ${err}`);
        }
      }
      spinner.stop('Project files created');
    } catch (err) {
      spinner.stop('Failed to create project files');
      throw err;
    }

    // Install dependencies
    await installDependencies(projectPath, options);

    // Success message
    const nextSteps = [`cd ${projectName}`];
    if (figmaProjectId && figmaAccessToken) {
      nextSteps.push('npm run fetch');
    }
    nextSteps.push('npm run start');

    p.note(nextSteps.join('\n'), 'Next steps');

    const outroMessage = includeExamples
      ? 'Project created successfully with sample components! First, fetch your Figma data (optional), then start the documentation site.'
      : 'Blank project created successfully! First, fetch your Figma data, then start the documentation site.';

    p.outro(chalk.green(outroMessage));
  } catch (error) {
    if (error instanceof CreateError) {
      p.cancel(chalk.red(`Error: ${error.message}`));
    } else {
      p.cancel(chalk.red(`Unexpected error: ${error}`));
    }
    process.exit(1);
  }
};

export default create;
