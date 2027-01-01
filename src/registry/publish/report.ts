import chalk from 'chalk';
import { formatCount, formatDurationMs } from '../../utils/duration';
import { Logger } from '../../utils/logger';
import { logItemFailures } from '../failures';

/** e.g. "7 artifacts, 2 source files". Omits zero counts. */
export const describeContents = (artifacts: number, sourceFiles: number): string =>
  [artifacts && formatCount(artifacts, 'artifact'), sourceFiles && formatCount(sourceFiles, 'source file')].filter(Boolean).join(', ');

type PublishReportOptions = {
  /** Singular, such as "component" or "token set". */
  noun: string;
  ids: string[];
  url: string;
  isDryRun: boolean;
};

/**
 * The output of a publish run over several items: one line per published or failed item, then the
 * warnings, the errors and a summary. Unchanged items are only counted.
 */
export class PublishReport {
  private readonly startedAtMs = Date.now();
  private readonly idWidth: number;
  private readonly failures = new Map<string, string>();
  private readonly warnings: string[] = [];
  readonly publishedIds: string[] = [];
  private unchangedCount = 0;
  /** The latest line. It waits for the next one, because the last line has a different symbol. */
  private heldLine: ((isLast: boolean) => void) | null = null;

  constructor(private readonly options: PublishReportOptions) {
    this.idWidth = Math.max(0, ...options.ids.map((id) => id.length));
    Logger.log(`Publishing ${options.noun}s ${options.isDryRun ? '(dry run)' : `to ${options.url}`}…`);
  }

  published(id: string, details: string): void {
    this.publishedIds.push(id);
    this.addLine(`${id.padEnd(this.idWidth)}  ${chalk.gray(details)}`, 'success');
  }

  unchanged(): void {
    this.unchangedCount += 1;
  }

  failed(id: string, message: string): void {
    this.failures.set(id, message);
    this.addLine(id, 'error');
  }

  /** Logged after the list, so that it does not split the list. */
  warn(message: string): void {
    this.warnings.push(message);
  }

  /** Prints the rest of the report. Returns the ids that failed. */
  finish(): string[] {
    this.heldLine?.(true);
    this.heldLine = null;
    this.warnings.forEach((warning) => Logger.warn(warning));
    logItemFailures(this.failures);

    const { noun, isDryRun } = this.options;
    const unchanged = `${this.unchangedCount} unchanged`;
    if (this.publishedIds.length > 0) {
      const count = formatCount(this.publishedIds.length, noun);
      const elapsed = formatDurationMs(Date.now() - this.startedAtMs);
      Logger.success(
        `${isDryRun ? `${count} would be published` : `Published ${count} in ${elapsed}`}${this.unchangedCount > 0 ? ` (${unchanged})` : ''}`
      );
    } else if (this.unchangedCount > 0) {
      Logger.success(`${formatCount(this.unchangedCount, noun)} unchanged`);
    }
    return [...this.failures.keys()];
  }

  private addLine(message: string, status: 'success' | 'error'): void {
    this.heldLine?.(false);
    this.heldLine = (isLast) => Logger.listItem(message, { status, isLast });
  }
}
