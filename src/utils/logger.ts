import { AsyncLocalStorage } from 'async_hooks';

import chalk from 'chalk';

/** Logical source of a log line. `HANDOFF_LOG_SCOPES` filters by it, and debug output shows it as a tag. */
export type LogScope = 'handoff' | 'vite' | 'next';

type ConsoleMethod = 'log' | 'warn' | 'error';

type LogBuffer = { lines: { method: ConsoleMethod; args: unknown[] }[]; isOpen: boolean };

const CLEAR_LINE = '\r\x1b[K';
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** The buffer of the enclosing {@link Logger.grouped} call. */
const activeBuffer = new AsyncLocalStorage<LogBuffer>();

/**
 * Env (e.g. project `.env` via `dotenv/config`):
 * - `HANDOFF_LOG_LEVEL` — `debug` | `info` | `warn` | `error` | `silent` (default: `info`).
 *   Controls minimum severity: at `warn`, info/success/debug lines are hidden; at `error`, only errors.
 * - `HANDOFF_LOG_SCOPES` — comma-separated allowlist: `handoff`, `vite`, `next`. Defaults to all three if unset or empty.
 *
 * Programmatic `Logger.init({ debug: true })` (Handoff `debug` flag) forces debug-level verbosity unless overridden.
 */
export class Logger {
  /** From Handoff constructor; enables debug lines together with env. */
  private static debugMode = false;

  /** Minimum message severity to print: 0=debug, 1=info, 2=warn, 3=error. `silent` uses 99. */
  private static severityThreshold = 1;

  /** Enabled scopes; defaults to all of `handoff`, `vite`, `next`. */
  private static scopesFilter: Set<LogScope> = new Set<LogScope>(['handoff', 'vite', 'next']);

  private static showsTime = false;

  private static activeSpinner: NodeJS.Timeout | null = null;

  static init(options?: { debug?: boolean }) {
    this.applyEnvConfig();
    if (options?.debug !== undefined) {
      this.debugMode = options.debug;
    }
    if (options?.debug === true) {
      this.severityThreshold = 0;
    }
  }

  /** Re-read `process.env` (useful if env is loaded after first `init`). */
  static applyEnvConfig() {
    this.severityThreshold = 1;
    const allScopes: LogScope[] = ['handoff', 'vite', 'next'];
    this.scopesFilter = new Set(allScopes);

    const levelRaw = process.env.HANDOFF_LOG_LEVEL?.trim().toLowerCase();
    const levelMap: Record<string, number> = {
      debug: 0,
      info: 1,
      warn: 2,
      error: 3,
      silent: 99,
    };
    if (levelRaw && levelRaw in levelMap) {
      this.severityThreshold = levelMap[levelRaw];
    }

    const scopesRaw = process.env.HANDOFF_LOG_SCOPES?.trim();
    if (scopesRaw) {
      const set = new Set<LogScope>();
      for (const part of scopesRaw.split(',')) {
        const s = part.trim().toLowerCase();
        if (s === 'handoff' || s === 'vite' || s === 'next') {
          set.add(s);
        }
      }
      if (set.size > 0) {
        this.scopesFilter = set;
      }
    }
  }

  /**
   * Holds back the lines that `run` and its async work log, and prints them together when it ends, so
   * parallel tasks do not mix their output.
   */
  static async grouped<T>(run: () => Promise<T>): Promise<T> {
    const buffer: LogBuffer = { lines: [], isOpen: true };
    try {
      return await activeBuffer.run(buffer, run);
    } finally {
      // A line that arrives after the block is printed goes straight to the console.
      buffer.isOpen = false;
      for (const { method, args } of buffer.lines) console[method](...args);
    }
  }

  private static write(method: ConsoleMethod, ...args: unknown[]) {
    const buffer = activeBuffer.getStore();
    if (buffer?.isOpen) {
      buffer.lines.push({ method, args });
      return;
    }
    // The spinner redraws itself below the new line on its next frame.
    if (this.activeSpinner) process.stdout.write(CLEAR_LINE);
    console[method](...args);
  }

  private static scopeEnabled(scope: LogScope): boolean {
    return this.scopesFilter.has(scope);
  }

  private static isDebug(): boolean {
    return this.debugMode || this.severityThreshold === 0;
  }

  /** Message severities: debug=0, info-tier=1, warn=2, error=3 */
  private static shouldEmit(severity: 0 | 1 | 2 | 3): boolean {
    return severity >= this.severityThreshold;
  }

  /** Short label in debug output, so you can scan for handoff vs vite vs next. */
  private static scopeTag(scope: LogScope): string {
    const tags: Record<LogScope, string> = {
      handoff: chalk.blue.bold('[handoff]'),
      vite: chalk.magenta.bold('[vite]'),
      next: chalk.green.bold('[next]'),
    };
    return tags[scope];
  }

  /** Debug output names the time and the source of every line. Other output shows the time only in watch mode. */
  private static prefix(scope: LogScope): string {
    const now = new Date();
    if (this.isDebug()) return `${chalk.gray(`[${now.toISOString()}]`)} ${this.scopeTag(scope)} `;
    return this.showsTime ? `${chalk.gray(now.toTimeString().slice(0, 8))} ` : '';
  }

  /** The lines after the first are indented, so a multi-line message reads as one entry. */
  private static format(scope: LogScope, body: string, symbol = ''): string {
    if (!body && !this.isDebug()) return '';
    if (!symbol) return `${this.prefix(scope)}${body}`;
    const indent = ' '.repeat(this.showsTime && !this.isDebug() ? 'HH:MM:SS ✓ '.length : 2);
    return `${this.prefix(scope)}${symbol} ${body.replace(/\n(?=.)/g, `\n${indent}`)}`;
  }

  /** Show the time on every line from now on. Watch mode calls this when startup ends. */
  static showTime() {
    this.showsTime = true;
  }

  /**
   * Shows that a step of several seconds is running, and returns the function that ends it. A terminal
   * gets a spinner that leaves no trace. Other output, such as a CI log, gets one line.
   */
  static progress(message: string): () => void {
    if (!this.scopeEnabled('handoff') || !this.shouldEmit(1)) return () => {};
    if (!process.stdout.isTTY || process.env.TERM === 'dumb' || this.isDebug() || this.activeSpinner) {
      this.log(`${message}…`);
      return () => {};
    }
    let frame = 0;
    const draw = () => process.stdout.write(`${CLEAR_LINE}${chalk.cyan(SPINNER_FRAMES[frame++ % SPINNER_FRAMES.length])} ${message}…`);
    draw();
    const spinner = setInterval(draw, 80);
    spinner.unref();
    this.activeSpinner = spinner;
    return () => {
      if (this.activeSpinner !== spinner) return;
      clearInterval(spinner);
      this.activeSpinner = null;
      process.stdout.write(CLEAR_LINE);
    };
  }

  static log(message: string, scope: LogScope = 'handoff') {
    if (!this.scopeEnabled(scope) || !this.shouldEmit(1)) return;
    this.write('log', this.format(scope, message));
  }

  static info(message: string, scope: LogScope = 'handoff') {
    this.log(message, scope);
  }

  static success(message: string, scope: LogScope = 'handoff') {
    if (!this.scopeEnabled(scope) || !this.shouldEmit(1)) return;
    this.write('log', this.format(scope, message, chalk.green('✓')));
  }

  static warn(message: string, scope: LogScope = 'handoff') {
    if (!this.scopeEnabled(scope) || !this.shouldEmit(2)) return;
    // Vite often passes strings that already contain ANSI, so its colors stay as they are.
    this.write('warn', this.format(scope, scope === 'vite' ? message : chalk.yellow(message), chalk.yellow('⚠')));
  }

  /** Prints the message and the cause. The stack trace of the cause goes to debug output. */
  static error(message: string, error?: any, scope: LogScope = 'handoff') {
    if (!this.scopeEnabled(scope) || !this.shouldEmit(3)) return;
    const cause = error ? (error instanceof Error ? error.message : String(error)) : '';
    const text = cause ? `${message.replace(/:$/, '')}: ${cause}` : message;
    this.write('error', this.format(scope, scope === 'vite' ? text : chalk.red(text), chalk.red('✗')));
    if (error instanceof Error && error.stack) this.debug(error.stack, undefined, scope);
  }

  static debug(message: string, data?: any, scope: LogScope = 'handoff') {
    if (this.severityThreshold >= 99) return;
    if (!this.scopeEnabled(scope) || !this.isDebug()) return;
    this.write('log', this.format(scope, chalk.gray(message)));
    if (data) {
      this.write('log', data);
    }
  }

  /**
   * Log one line from a child process. Child ANSI is preserved (no extra chalk on the line).
   */
  static childProcessLine(line: string, scope: LogScope = 'next') {
    if (!this.scopeEnabled(scope) || !this.shouldEmit(1)) return;
    this.write('log', this.format(scope, line));
  }

  /** Forward a completed child-process buffer (e.g. from `spawn.sync` with stdio pipe) line-by-line. */
  static childProcessBuffer(buffer: Buffer | null | undefined, scope: LogScope = 'next') {
    if (!buffer?.length) return;
    const text = buffer.toString('utf8');
    for (const line of text.split(/\r?\n/)) {
      this.childProcessLine(line, scope);
    }
  }
}
