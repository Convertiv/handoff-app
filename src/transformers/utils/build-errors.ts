import path from 'path';
import type { BuildInputs } from '../../cache/build-inputs';
import { formatNames } from '../../utils/duration';
import { Logger } from '../../utils/logger';

/** A failed build step of a component. `step` heads the report when the error names no source location. */
export type ComponentBuildFailure = { componentId: string; step: string; error: unknown };

type ErrorDetails = { location?: string; text: string };

type EsbuildMessage = { text: string; location?: { file: string; line: number; column: number } | null };

/** The message, then a code frame, then `<file> <line>:<column>  <rule>`. */
const SASS_ERROR = /^([^\n]+)\n\s*╷\n[\s\S]*?╵\n\s+(\S[^\n]*?) (\d+):(\d+)\s{2,}/;

const relativeTo = (workingPath: string, file: string): string => path.relative(workingPath, path.resolve(file)) || file;

/** What a reader acts on: the source location when the error has one, the message and the code frame. */
export const describeBuildError = (error: unknown, workingPath: string): ErrorDetails[] => {
  const { message, frame, errors } = (error ?? {}) as { message?: string; frame?: string; errors?: EsbuildMessage[] };

  // An esbuild failure lists its messages. Its own message repeats them after a count.
  if (Array.isArray(errors) && errors.length > 0 && errors.every((entry) => typeof entry?.text === 'string')) {
    return errors.map(({ text, location }) => ({
      // esbuild columns start at 0, editor columns at 1.
      location: location ? `${relativeTo(workingPath, location.file)}:${location.line}:${location.column + 1}` : undefined,
      text,
    }));
  }

  // Vite and Rollup put the names of the failed plugins first.
  const text = (message ?? String(error)).replace(/^(\[[\w:-]+\] )+/, '');
  // A Sass message lists the import trail of the entry, which differs for every component that loads the
  // broken file. The first line of the trail is where the error is.
  const sass = SASS_ERROR.exec(text);
  if (sass) {
    return [{ location: `${relativeTo(workingPath, sass[2])}:${sass[3]}:${sass[4]}`, text: sass[1] }];
  }

  // Vite's Sass errors already hold the frame twice in the message. Keep only the first copy.
  const frameStart = frame ? text.indexOf(frame) : -1;
  return [{ text: !frame ? text : frameStart === -1 ? `${text}\n${frame}` : text.slice(0, frameStart + frame.length) }];
};

const logStack = (error: unknown): void => {
  if (error instanceof Error && error.stack) Logger.debug(error.stack);
};

/** Logs a failed build step that belongs to no single component, such as the global styles. */
export const logBuildError = (step: string, error: unknown, workingPath: string): void => {
  for (const { location, text } of describeBuildError(error, workingPath)) Logger.error(`${location ?? step}\n${text}`);
  logStack(error);
};

/** Marks the component as failed. `processComponents` reports the error when the run ends. */
export const recordBuildError = (inputs: BuildInputs, step: string, error: unknown): void => {
  inputs.failed = true;
  inputs.errors.push({ step, error });
};

/** Logs each distinct error once with the components it affects, because one broken file can fail many. */
export const logComponentFailures = (failures: ComponentBuildFailure[], workingPath: string): void => {
  const groups = new Map<string, { headings: Set<string>; text: string; componentIds: Set<string>; error: unknown }>();
  for (const { componentId, step, error } of failures) {
    for (const { location, text } of describeBuildError(error, workingPath)) {
      const key = `${location ?? ''}\n${text}`;
      const group = groups.get(key) ?? { headings: new Set<string>(), text, componentIds: new Set<string>(), error };
      group.headings.add(location ?? step);
      group.componentIds.add(componentId);
      groups.set(key, group);
    }
  }
  for (const { headings, text, componentIds, error } of groups.values()) {
    Logger.error(`${formatNames([...headings])}\n${text}\nAffects ${formatNames([...componentIds])}`);
    logStack(error);
  }
};
