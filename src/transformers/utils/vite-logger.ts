import { LogOptions, Logger as ViteLogger } from 'vite';
import { Logger } from '../../utils/logger';

/** Vite's info lines go to the debug level, because the build prints its own line per component. */
export const createViteLogger = (): ViteLogger => {
  const warnedMessages = new Set<string>();

  return {
    hasWarned: false,
    info(msg: string, options?: LogOptions) {
      Logger.debug(msg, undefined, 'vite');
    },
    warn(msg: string, options?: LogOptions) {
      this.hasWarned = true;
      Logger.warn(msg, 'vite');
    },
    warnOnce(msg: string, options?: LogOptions) {
      if (warnedMessages.has(msg)) return;
      warnedMessages.add(msg);
      this.hasWarned = true;
      Logger.warn(msg, 'vite');
    },
    error(msg: string, options?: LogOptions) {
      // The caller reports the error that a failed build throws.
      if (msg.includes('Build failed in')) {
        Logger.debug(msg, undefined, 'vite');
        return;
      }
      Logger.error(msg, undefined, 'vite');
    },
    clearScreen(type: string) {
      // No-op to preserve terminal history
    },
    hasErrorLogged(error: Error) {
      return false;
    },
  };
};

