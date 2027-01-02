import buildCommand from './build';
import buildAppCommand from './build/app';
import buildComponentsCommand from './build/components';
import checkoutCommand from './checkout';
import cleanCommand from './clean';
import dbMigrateCommand from './db/migrate';
import devCommand from './dev';
import ejectConfigCommand from './eject/config';
import ejectPagesCommand from './eject/pages';
import ejectSkillCommand from './eject/skill';
import ejectThemeCommand from './eject/theme';
import fetchCommand from './fetch';
import initCommand from './init';
import loginCommand from './login';
import logoutCommand from './logout';
import makeComponentCommand from './make/component';
import makePageCommand from './make/page';
import makeScreenCommand from './make/screen';
import pullCommand from './pull';
import publishCommand from './publish';
import { pushCommands } from './push';
import scaffoldCommand from './scaffold';
import startCommand from './start';
import upgradeCatalogCommand from './upgrade/catalog';
import validateComponentsCommand from './validate/components';

export const commands = [
  buildCommand,
  buildAppCommand,
  buildComponentsCommand,
  checkoutCommand,
  cleanCommand,
  dbMigrateCommand,
  devCommand,
  ejectConfigCommand,
  ejectPagesCommand,
  ejectSkillCommand,
  ejectThemeCommand,
  fetchCommand,
  initCommand,
  loginCommand,
  logoutCommand,
  makePageCommand,
  makeComponentCommand,
  makeScreenCommand,
  publishCommand,
  pullCommand,
  ...pushCommands,
  scaffoldCommand,
  startCommand,
  upgradeCatalogCommand,
  validateComponentsCommand,
];
