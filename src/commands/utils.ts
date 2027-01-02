import chalk from 'chalk';
import fs from 'fs-extra';
import path from 'path';
import { Argv } from 'yargs';
import Handoff, { HandoffOptions } from '../';
import { HandoffBuildError } from '../app-builder';
import { loadProfileEnv, resolveProfileSelection } from '../config';
import { ComponentBuildError } from '../transformers/preview/component/builder';
import { PatternBuildError } from '../transformers/preview/pattern/builder';
import { REGISTRY_ENTITY_KINDS } from '../registry/content-kinds';
import { ensureHandoffDirectory, findDataIgnoreRule, getHandoffDirectory } from '../utils/handoff-directory';
import { Logger } from '../utils/logger';
import { getPackageVersion } from '../utils/version';
import { SharedArgs } from './types';

/**
 * The `type` argument accepted by publish and checkout, or `all` for every kind. `catalog` covers
 * every catalog item. An item's lane comes from its declaration, so the command line names items and
 * never a lane.
 */
export const REGISTRY_TARGET_KINDS = ['catalog', 'pages', 'tokens', 'assets', 'all'] as const;
export type RegistryTargetKind = (typeof REGISTRY_TARGET_KINDS)[number];

/**
 * The `type` argument accepted by the deprecated `push` / `pull` aliases: the plural content kinds the
 * published docs name. This list keeps `components` and `patterns`, which the canonical commands do
 * not take, and omits `catalog`, which the docs do not describe.
 */
export const COMPAT_TARGET_KINDS = [...REGISTRY_ENTITY_KINDS, 'all'] as const;
export type CompatTargetKind = (typeof COMPAT_TARGET_KINDS)[number];

/** The logo mark beside the name and version. Its left shape keeps the terminal's text color, to suit dark and light themes. */
const formatMark = (name: string, version: string): string => {
  const blue = chalk.hex('#0372E1');
  // With 16 colors, chalk turns the brand pink into white.
  const pink = chalk.level === 1 ? chalk.magentaBright : chalk.hex('#D496F1');
  return [
    ` ▜███ ${blue('▟██▙')}`,
    `  ▀▜█ ${blue('▜██▛')}   ${name}`,
    `  ▄▟█ ${pink('██▙▖')}   ${chalk.gray(version)}`,
    ` ▟███ ${pink('████')}`,
  ].join('\n');
};

/**
 * Prints the header of `start`, `dev` and `build`: the logo mark in a color terminal, one line elsewhere.
 * Call it before the config loads, so that config warnings come after it. The profile env file is loaded
 * first because it can set the log level.
 */
export const logHeader = (args: SharedArgs): void => {
  loadProfileEnv(resolveProfileSelection(args.profile)?.name);
  Logger.init({ debug: args.debug });
  const name = chalk.bold('Handoff');
  const version = getPackageVersion();
  if (Logger.isInteractive() && chalk.level > 0) Logger.log(`\n${formatMark(name, version)}`);
  else Logger.log(`${name} ${version}`);
  Logger.log('');
};

export const createHandoff = (args: SharedArgs, options: Pick<HandoffOptions, 'profileWithoutConfig'> = {}): Handoff =>
  new Handoff({
    debug: args.debug,
    force: args.force,
    configPath: args.config,
    profile: args.profile,
    dryRun: args.dryRun,
    // yargs gives `--no-build` as `build: false`; anything else leaves the build in place.
    skipBuild: args.build === false,
    ...options,
  });

/**
 * Says when Git ignores the documents that screens store. That is a valid choice, so it is not a warning.
 * The ignore rules in `.handoff` are written first, so removing the reported rule never exposes the saved logins.
 */
export const reportIgnoredScreenData = async (handoff: Handoff): Promise<void> => {
  ensureHandoffDirectory(handoff.workingPath);
  const dataPath = path.join(getHandoffDirectory(handoff.workingPath), 'data');
  const hasDocuments =
    fs.existsSync(dataPath) && fs.readdirSync(dataPath, { recursive: true }).some((file) => String(file).endsWith('.json'));
  const rule = hasDocuments ? await findDataIgnoreRule(handoff.workingPath) : null;
  if (rule) Logger.info(`Screen data in .handoff/data is not committed (ignored by ${rule}).`);
};

/**
 * Run a build command. Expected failures, such as an invalid target or components that failed to
 * build, print one line and exit non-zero. Their causes are already logged. Unexpected errors keep
 * their stack trace.
 */
export const runBuildCommand = async (run: () => Promise<unknown>): Promise<void> => {
  try {
    await run();
  } catch (error) {
    Logger.endProgress();
    if (error instanceof HandoffBuildError || error instanceof ComponentBuildError || error instanceof PatternBuildError) {
      Logger.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
};

/**
 * Run a registry command against a fresh Handoff. A selected profile may name a saved login instead
 * of a config file, because here the profile selects the registry. Registry failures are the
 * user's to act on, so they surface as one actionable line and a non-zero exit rather than a stack
 * trace.
 */
export const runRegistryCommand = async (args: SharedArgs, run: (handoff: Handoff) => Promise<unknown>): Promise<void> => {
  const handoff = createHandoff(args, { profileWithoutConfig: 'saved-login' });
  try {
    await run(handoff);
  } catch (error) {
    Logger.endProgress();
    Logger.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
};

export const getSharedOptions = (yargs: Argv) => {
  return yargs.options({
    config: {
      alias: 'c',
      type: 'string',
      description: 'Path to config file, relative to the working directory',
    },
    force: {
      alias: 'f',
      type: 'boolean',
      description: 'Force action',
    },
    debug: {
      alias: 'd',
      type: 'boolean',
      description: 'Enable debug mode',
    },
    profile: {
      type: 'string',
      description:
        'Config profile merged onto the base config (handoff.config.<profile>.*), and the saved login that registry commands use; overrides HANDOFF_PROFILE',
    },
  });
};

/** Shared options plus the transfer options: publish and its compatibility aliases use these. */
export const getPublishOptions = (yargs: Argv) =>
  getSharedOptions(yargs).options({
    'dry-run': {
      type: 'boolean',
      description: 'Report what would be published without contacting the registry (the build still runs; add --no-build to skip it)',
    },
    build: {
      type: 'boolean',
      default: true,
      description: 'Run a fresh build first; use --no-build to publish the existing output',
    },
  });

/** Shared options plus `--dry-run`: checkout and its compatibility aliases use these. */
export const getCheckoutOptions = (yargs: Argv) =>
  getSharedOptions(yargs).options({
    'dry-run': {
      type: 'boolean',
      description: 'Report what would be written without changing any workspace file',
    },
  });

/**
 * Positional `type` + variadic `id`, shared by publish, checkout, and their compatibility aliases.
 * `choices` is always declared: yargs allows an omitted optional positional while still rejecting an
 * unrecognized one, so the deprecated commands get the same guard as the canonical ones.
 */
export const withTargetPositionals = <TKind extends string>(yargs: Argv, verb: 'publish' | 'checkout', choices: readonly TKind[]) =>
  yargs
    .positional('type', {
      describe: `The kind of content to ${verb}, or "all" for every kind`,
      choices,
      type: 'string',
    })
    .positional('id', {
      describe: `The stable id (catalog item id, page id, token set id, or asset collection); omit to ${verb} all of that kind`,
      type: 'string',
      array: true,
    });

/** Dispatch one `type` argument to the matching Handoff entry point. */
export const runTarget = (handoff: Handoff, type: RegistryTargetKind, ids: string[] | undefined, verb: 'publish' | 'checkout') => {
  if (type === 'all') {
    return verb === 'publish' ? handoff.publishAll() : handoff.checkoutAll();
  }
  if (type === 'catalog') {
    return verb === 'publish' ? handoff.publishCatalog(ids) : handoff.checkoutCatalog(ids);
  }
  return verb === 'publish' ? handoff.publishKind(type, ids) : handoff.checkoutKind(type, ids);
};
