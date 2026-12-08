/**
 * What this channel reports UPWARD when a call to Slack failed: to the kernel
 * as a send or reaction outcome, a roster's `statusDetail` / `statusCode`, a readiness issue and a directory refusal, and to operators as the connection state and the reconnect route of the admin page
 * (idaria ADR 0406).
 *
 * Three rules hold for every text here:
 *
 *  - **A stable code.** Lower snake case, one per failure class, never built
 *    from platform text. Where the contract has a `code` field, that field
 *    keeps its contract value; the code of this module rides in the sentence,
 *    so the operator finds the log line from what they see.
 *  - **A fixed sentence** written here, in English. It may carry the HTTP
 *    status. It never carries the platform's error text, a response body, a
 *    URL, a token or a platform id: the kernel hands these strings to models
 *    and into the operator UI.
 *  - **The original goes to the server log** under the same code
 *    ({@link logPlatformError}), from an allow-list of fields.
 */

export const PLATFORM_ERROR_TEXT = Object.freeze({
  send_failed: 'Slack did not accept the message.',
  user_unknown: 'Slack does not know this user.',
  user_lookup_failed: 'Slack did not complete the lookup of this person.',
  not_in_channel: 'The app is not a member of this conversation.',
  channel_unknown: 'Slack does not know this conversation, or the app cannot see it.',
  channel_archived: 'The conversation is archived.',
  missing_scope: 'The Slack app lacks a bot scope needed for this.',
  reaction_forbidden: 'The app may not react to this message.',
  reaction_failed: 'Slack did not accept the reaction.',
  member_list_failed: 'Slack did not return the member list.',
  conversation_check_failed: 'Slack did not answer the check of this conversation.',
  directory_missing_scope: 'The people search needs the users:read and users:read.email bot scopes and a valid token.',
  directory_failed: 'The people search in Slack failed.',
  token_check_failed: 'The bot token could not be checked with Slack.',
  token_rejected: 'Slack rejected the bot token.',
  connection_failed: 'The Socket Mode connection to Slack could not be started.',
  reconnect_failed: 'The reconnect failed.',
} as const);

export type PlatformErrorCode = keyof typeof PLATFORM_ERROR_TEXT;

/** The HTTP status an error carries (`status` or `statusCode`), if it is a real one. */
export function platformErrorStatus(err: unknown): number | undefined {
  const record = (err ?? {}) as { status?: unknown; statusCode?: unknown };
  const status = typeof record.status === 'number' ? record.status : record.statusCode;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

/** The fixed sentence of `code`, with the code and, if known, the HTTP status. */
export function platformErrorText(code: PlatformErrorCode, status?: number): string {
  const reference = status !== undefined ? `HTTP ${String(status)}, code ${code}` : `code ${code}`;
  return `${PLATFORM_ERROR_TEXT[code]} (${reference})`;
}

/** Slack API errors that mean the token itself is not accepted. */
const REJECTED_TOKEN = new Set(['invalid_auth', 'not_authed', 'account_inactive', 'token_revoked', 'token_expired']);

/** The code of a failed connect: a rejected token is named, anything else is `fallback`. */
export function connectionErrorCode(err: unknown, fallback: PlatformErrorCode): PlatformErrorCode {
  const slack = (err as { data?: { error?: unknown } } | null)?.data?.error;
  return typeof slack === 'string' && REJECTED_TOKEN.has(slack) ? 'token_rejected' : fallback;
}

const MAX_LOGGED_LENGTH = 500;

/** Slack bot, user and app-level tokens: never in a log line. */
const TOKEN = /x(?:app|ox[a-z])-[A-Za-z0-9-]+/g;

function oneLine(text: string): string {
  return text.replace(TOKEN, '<token>').replace(/\s+/g, ' ').trim().slice(0, MAX_LOGGED_LENGTH);
}

/** One line of the allow-listed fields of an error, for the server log only. */
export function describeErrorForLog(err: unknown): string {
  const record = (err ?? {}) as Record<string, unknown>;
  const fields: string[] = [];
  if (err instanceof Error && err.name) fields.push(`name=${oneLine(err.name)}`);
  const status = platformErrorStatus(err);
  if (status !== undefined) fields.push(`status=${String(status)}`);
  const platformCode = (record['data'] as { error?: unknown } | undefined)?.error ?? record['code'];
  if (typeof platformCode === 'string' || typeof platformCode === 'number') fields.push(`platformCode=${oneLine(String(platformCode))}`);
  fields.push(`message=${oneLine(err instanceof Error ? err.message : String(err))}`);
  if (typeof record['platformDetail'] === 'string') fields.push(`detail=${oneLine(record['platformDetail'])}`);
  return fields.join(' ');
}

/**
 * Log the original failure under the code the kernel receives. `context` is
 * plugin-written (what was attempted), never platform text.
 */
export function logPlatformError(
  code: PlatformErrorCode,
  context: string,
  err: unknown,
  log: (line: string) => void = (line) => console.warn(line),
): void {
  log(`[slack] ${code} ${context}: ${describeErrorForLog(err)}`);
}
