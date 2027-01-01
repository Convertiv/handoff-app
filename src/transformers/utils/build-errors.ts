import path from 'path';
import { stripVTControlCharacters } from 'util';
import type { BuildInputs } from '../../cache/build-inputs';
import { formatNames } from '../../utils/duration';
import { Logger } from '../../utils/logger';

/** `step` names what failed, such as "Style build". It is logged when the error has no source location. */
export type ComponentBuildFailure = { componentId: string; step: string; error: unknown };

type ErrorDetails = { location?: string; text: string };

type EsbuildMessage = { text: string; location?: { file: string; line: number; column: number } | null };

/** The message, then a code frame, then `<file> <line>:<column>  <rule>`. */
const SASS_ERROR = /^([^\n]+)\n\s*╷\n[\s\S]*?╵\n\s+(\S[^\n]*?) (\d+):(\d+)\s{2,}/;

const relativeTo = (workingPath: string, file: string): string => path.relative(workingPath, path.resolve(file)) || file;

/** Splits an error into source location and message. Without a location, the message keeps its code frame. */
export const describeBuildError = (error: unknown, workingPath: string): ErrorDetails[] => {
  const { message, frame: rawFrame, errors } = (error ?? {}) as { message?: string; frame?: string; errors?: EsbuildMessage[] };

  // esbuild puts each error in `errors`. `message` only joins them.
  if (Array.isArray(errors) && errors.length > 0 && errors.every((entry) => typeof entry?.text === 'string')) {
    return errors.map(({ text, location }) => ({
      // esbuild columns start at 0, editor columns at 1.
      location: location ? `${relativeTo(workingPath, location.file)}:${location.line}:${location.column + 1}` : undefined,
      text,
    }));
  }

  // Vite colors its messages in a terminal. It and Rollup put the names of the failed plugins first.
  const frame = rawFrame && stripVTControlCharacters(rawFrame);
  const text = stripVTControlCharacters(message ?? String(error)).replace(/^(\[[\w:-]+\] )+/, '');
  // A Sass message ends with the chain of files that led to the error, which differs per component. The
  // first file in the chain has the error.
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

/** Logs an error that is not from a component, such as an error in the global styles. */
export const logBuildError = (step: string, error: unknown, workingPath: string): void => {
  for (const { location, text } of describeBuildError(error, workingPath)) Logger.error(`${location ?? step}\n${text}`);
  logStack(error);
};

/** Marks the component as failed. `processComponents` logs the error when the run ends. */
export const recordBuildError = (inputs: BuildInputs, step: string, error: unknown): void => {
  inputs.failed = true;
  inputs.errors.push({ step, error });
};

/** Logs an error once when it fails several components, such as an error in a shared file. */
export const logComponentFailures = (failures: ComponentBuildFailure[], workingPath: string): void => {
  const groups = new Map<string, { location?: string; steps: Set<string>; text: string; componentIds: Set<string>; error: unknown }>();
  for (const { componentId, step, error } of failures) {
    for (const { location, text } of describeBuildError(error, workingPath)) {
      const key = `${location ?? ''}\n${text}`;
      const group = groups.get(key) ?? { location, steps: new Set<string>(), text, componentIds: new Set<string>(), error };
      group.steps.add(step);
      group.componentIds.add(componentId);
      groups.set(key, group);
    }
  }
  for (const { location, steps, text, componentIds, error } of groups.values()) {
    const heading = location ?? `${formatNames([...steps])} failed`;
    Logger.error(`${heading}\n${text}\nAffects ${formatNames([...componentIds])}`);
    logStack(error);
  }
};
