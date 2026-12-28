import { Logger } from '../../utils/logger';

/**
 * Logs a failed component build step with what a reader acts on: the error message and, for a Vite or
 * Rollup error, its code frame. The stack trace points into the bundler, so it goes to debug output.
 */
export const logBuildError = (summary: string, error: unknown): void => {
  const { message, frame, stack } = (error ?? {}) as { message?: string; frame?: string; stack?: string };
  const text = message ?? String(error);
  // Vite's Sass errors already hold the frame twice in the message. Keep only the first copy.
  const frameStart = frame ? text.indexOf(frame) : -1;
  const details = !frame ? text : frameStart === -1 ? `${text}\n${frame}` : text.slice(0, frameStart + frame.length);
  Logger.error(`${summary}: ${details}`);
  if (stack) Logger.debug(stack);
};
