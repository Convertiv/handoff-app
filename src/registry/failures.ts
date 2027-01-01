import { formatCount, formatNames } from '../utils/duration';
import { Logger } from '../utils/logger';

/** One cause, such as a rejected token, can fail every item, so each message is logged once. */
export const logItemFailures = (messagesById: Map<string, string>): void => {
  const idsByMessage = new Map<string, string[]>();
  for (const [id, message] of messagesById) {
    idsByMessage.set(message, [...(idsByMessage.get(message) ?? []), id]);
  }
  idsByMessage.forEach((ids, message) => Logger.error(`${message}\nAffects ${formatNames(ids)}`));
};

export const describeFailedItems = (ids: string[], noun: string, verb: 'publish' | 'check out'): string =>
  `${formatCount(ids.length, noun)} failed to ${verb}: ${formatNames(ids)}`;
