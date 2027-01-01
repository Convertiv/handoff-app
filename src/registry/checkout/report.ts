import chalk from 'chalk';
import path from 'path';
import Handoff from '../../index';
import { formatCount } from '../../utils/duration';
import { Logger } from '../../utils/logger';

export const logCheckoutHeading = (handoff: Handoff, noun: string, url: string): void =>
  Logger.log(`Checking out ${noun}s ${handoff.dryRun ? '(dry run)' : `from ${url}`}…`);

/** One line per file, such as "create     pages/system.md". */
export const describePlannedWrites = (handoff: Handoff, targets: string[], conflicts: string[]): string[] => {
  const conflicting = new Set(conflicts);
  return targets.map((target) => {
    const action = conflicting.has(target) ? 'overwrite' : 'create';
    return `${action.padEnd('overwrite'.length)}  ${path.relative(handoff.workingPath, target) || target}`;
  });
};

/** For token and asset checkouts, which write the files of every item in one step. */
export const logCheckedOutItems = (items: { id: string; fileCount: number }[]): void => {
  const idWidth = Math.max(0, ...items.map(({ id }) => id.length));
  items.forEach(({ id, fileCount }, index) =>
    Logger.listItem(`${id.padEnd(idWidth)}  ${chalk.gray(formatCount(fileCount, 'file'))}`, {
      status: 'success',
      isLast: index === items.length - 1,
    })
  );
};

export const logCheckoutSummary = (handoff: Handoff, count: number, noun: string, cancelledCount = 0): void => {
  const cancelled = cancelledCount > 0 ? ` (${cancelledCount} cancelled)` : '';
  if (count > 0) {
    Logger.success(
      handoff.dryRun ? `${formatCount(count, noun)} would be checked out` : `Checked out ${formatCount(count, noun)}${cancelled}`
    );
  } else if (cancelledCount > 0) {
    Logger.warn('Checkout cancelled. No files were written.');
  }
};
