import type { ConversationReaction } from '@idaria/plugin-api';
import type {
  ConversationReactionOutcome,
  ConversationSendOptions,
  ConversationSendProvider,
  SendProviderCapabilities,
  TargetedDeliveryOutcome,
  TargetedMessage,
  TargetedSendProvider,
} from '@idaria/channel-sdk';

import { SYSTEM_SPEAKER, type SlackOutbox } from './outbox.js';
import { logPlatformError, platformErrorStatus, platformErrorText, type PlatformErrorCode } from './platformErrorText.js';
import { SLACK_CHANNEL_TYPE } from './renderer.js';

/** The channel user kind this plugin gives Slack members (`IncomingTurn.userRef.kind`). */
const SLACK_USER_KIND = 'slack-user';

/** `user:slack-user:<id>` — the principal form of a Slack member without a verified e-mail. */
const SLACK_PRINCIPAL = /^user:slack-user:([a-z0-9]+)$/;
const EMAIL_PRINCIPAL = /^user:([^:\s]+@[^:\s]+)$/;

/** What the providers need from the Slack channel besides the outbox. */
export interface SlackUserLookup {
  /** Member id for an e-mail address (`users.lookupByEmail`, bot scope `users:read.email`). Throws the Web API error. */
  userIdByEmail(email: string): Promise<string | undefined>;
}

/** What the providers need to set a reaction as one Slack app. */
export interface SlackReactor {
  /** `reactions.add` on the message `timestamp` of `channel` (bot scope `reactions:write`). Throws the Web API error. */
  addReaction(channel: string, timestamp: string, name: string): Promise<void>;
}

/**
 * The Slack emoji name of each kernel reaction (spec 2043 §5.14): `+1` is
 * Slack's thumbs-up (`:+1:`, alias `:thumbsup:`).
 */
export const SLACK_REACTION_NAMES: Readonly<Record<ConversationReaction, string>> = Object.freeze({ acknowledge: '+1' });

/**
 * Capabilities Slack declares: `asChannelKey` (the post goes out through
 * exactly the Slack app that key names, `slack-bot:<member id>`: the
 * installation's own app or an agent's own app, spec 2042 §5.3; an unknown
 * key is refused, never answered through another app); no polls or cards (the
 * sender falls back to a chat ballot, which is plain text); `@mentions` become
 * Slack member mentions.
 */
export const SLACK_SEND_CAPABILITIES: SendProviderCapabilities = Object.freeze({ mentions: true, asChannelKey: true });

/**
 * The conversation provider also sets reactions (`react`, spec 2043 §5.14):
 * a thumbs-up on a person's message, as exactly the app `asChannelKey` names.
 */
export const SLACK_CONVERSATION_CAPABILITIES: SendProviderCapabilities = Object.freeze({
  ...SLACK_SEND_CAPABILITIES,
  reactions: true,
});

/** One Slack app the providers can post as. */
export interface SlackSendBot {
  readonly outbox: SlackOutbox;
  readonly users: SlackUserLookup;
  readonly reactions: SlackReactor;
}

/**
 * The app a send goes out as: `undefined` = the installation's own app, else
 * the app with exactly that key. `undefined` back = no such app runs here.
 */
export type SlackBotLookup = (asChannelKey: string | undefined) => SlackSendBot | undefined;

export interface SlackSendProviders {
  readonly targeted: TargetedSendProvider;
  readonly conversation: ConversationSendProvider;
}

type Unreachable = Extract<TargetedDeliveryOutcome, { outcome: 'unreachable' }>;

type LogLine = (line: string) => void;

function unreachable(code: Unreachable['code'], message: string): Unreachable {
  return { outcome: 'unreachable', code, message };
}

/** `@slack/web-api` platform errors carry the API error string in `data.error`. */
function slackErrorCode(err: unknown): string | undefined {
  const data = (err as { data?: { error?: unknown } } | undefined)?.data;
  return typeof data?.error === 'string' ? data.error : undefined;
}

/** Slack API errors that mean "this app may not post there", each with its own sentence. */
const NOT_PERMITTED: Readonly<Record<string, PlatformErrorCode>> = Object.freeze({
  not_in_channel: 'not_in_channel',
  channel_not_found: 'channel_unknown',
  is_archived: 'channel_archived',
  missing_scope: 'missing_scope',
});

/**
 * A caught Slack failure as an outcome: the contract code, the fixed sentence
 * of `reason`, and the original in the log under the same reason (ADR-0406).
 */
function failed(code: Unreachable['code'], reason: PlatformErrorCode, err: unknown, log?: LogLine): Unreachable {
  logPlatformError(reason, 'send or reaction failed', err, log);
  return unreachable(code, platformErrorText(reason, platformErrorStatus(err)));
}

/** The outcome of a failed call; `fallback` names a failure Slack gave no known class for. */
function failure(err: unknown, fallback: PlatformErrorCode, log?: LogLine): Unreachable {
  const code = slackErrorCode(err);
  if (code === 'user_not_found' || code === 'users_not_found') return failed('user_not_found', 'user_unknown', err, log);
  const refused = code !== undefined && Object.hasOwn(NOT_PERMITTED, code) ? NOT_PERMITTED[code] : undefined;
  if (refused) return failed('not_permitted', refused, err, log);
  return failed('channel_error', fallback, err, log);
}

/** Slack errors of `reactions.add` that mean "this app may not react there" (docs.slack.dev/reference/methods/reactions.add). */
const REACTION_NOT_PERMITTED = new Set(['no_permission', 'thread_locked', 'not_reactable']);

/**
 * The outcome of a failed `reactions.add`: `already_reacted` is the goal
 * reached (the app's thumbs-up is there), everything else is unreachable
 * with a fixed sentence.
 */
function reactionFailure(err: unknown, log?: LogLine): ConversationReactionOutcome {
  const code = slackErrorCode(err);
  if (code === 'already_reacted') return { outcome: 'reacted' };
  if (code !== undefined && REACTION_NOT_PERMITTED.has(code)) {
    return failed('not_permitted', 'reaction_forbidden', err, log);
  }
  return failure(err, 'reaction_failed', log);
}

/** The text of a proactive message: mentions as Slack member mentions, attachments as plain links. */
export function proactiveText(message: TargetedMessage): string {
  let text = message.text;
  for (const mention of message.mentions ?? []) {
    if (mention.user.kind !== SLACK_USER_KIND) continue;
    text = text.replace(mention.text, `<@${mention.user.id}>`);
  }
  const links = (message.attachments ?? []).map((a) => `<${a.url}|${a.altText}>`);
  return [text, ...links].filter((part) => part.trim().length > 0).join('\n\n');
}

/** A poll or a card needs a channel that renders one; Slack declares neither, so nothing is posted. */
function refusedStructure(message: TargetedMessage): Unreachable | undefined {
  if (message.poll || message.card) {
    return unreachable('channel_error', 'Slack renders no polls or question cards here; send the ballot as plain text');
  }
  return undefined;
}

/** The Slack member a principal names: the channel's own user ref, or `user:slack-user:<id>`, or an e-mail principal. */
async function memberFor(
  target: { principalId: string; userRef?: { kind: string; id: string } },
  users: SlackUserLookup,
  log?: LogLine,
): Promise<string | Unreachable> {
  if (target.userRef) {
    return target.userRef.kind === SLACK_USER_KIND
      ? target.userRef.id
      : unreachable('no_binding', `a ${target.userRef.kind} user is not a Slack member`);
  }
  const principal = target.principalId.trim().toLowerCase();
  const byId = SLACK_PRINCIPAL.exec(principal);
  if (byId?.[1]) return byId[1].toUpperCase();
  const byEmail = EMAIL_PRINCIPAL.exec(principal);
  if (!byEmail?.[1]) return unreachable('no_binding', `no Slack member for ${target.principalId}`);
  try {
    const id = await users.userIdByEmail(byEmail[1]);
    return id ?? unreachable('user_not_found', `no Slack member with e-mail ${byEmail[1]}`);
  } catch (err) {
    return failure(err, 'user_lookup_failed', log);
  }
}

/**
 * Proactive sends for the kernel (Conductor reminders and approvals, a routine's
 * report, an agent's post): a direct message to one member and a post into a
 * conversation, through the app `asChannelKey` names. Everything leaves through
 * that app's {@link SlackOutbox} (the one emitter), as the text the kernel
 * made, with no name line. Unreachability is RETURNED, never thrown, as the
 * provider contracts require.
 */
export function createSlackSendProviders(lookup: SlackBotLookup, log?: LogLine): SlackSendProviders {
  const botFor = (asChannelKey: string | undefined): SlackSendBot | Unreachable =>
    lookup(asChannelKey === undefined ? undefined : asChannelKey.trim().toLowerCase()) ??
    unreachable('not_permitted', `no Slack app '${String(asChannelKey)}' runs in this installation; nothing was posted`);
  const isBot = (value: SlackSendBot | Unreachable): value is SlackSendBot => 'outbox' in value;

  const post = async (opts: SlackSendBot, conversationId: string, message: TargetedMessage): Promise<TargetedDeliveryOutcome> => {
    const refused = refusedStructure(message);
    if (refused) return refused;
    const text = proactiveText(message);
    if (text.trim().length === 0) return unreachable('channel_error', 'nothing to send');
    try {
      const { messageId } = await opts.outbox.deliverMessage(
        { text, speaker: SYSTEM_SPEAKER },
        { conversationId, conversationKey: `${SLACK_CHANNEL_TYPE}:${conversationId}` },
      );
      // The Slack `ts`: what a typed reply to this message points at (the kernel's open question).
      return { outcome: 'delivered', ...(messageId ? { messageId } : {}) };
    } catch (err) {
      return failure(err, 'send_failed', log);
    }
  };

  const targeted: TargetedSendProvider = {
    channelType: SLACK_CHANNEL_TYPE,
    supports: SLACK_SEND_CAPABILITIES,
    async sendToUser(target, message, sendOpts) {
      const bot = botFor(sendOpts?.asChannelKey);
      if (!isBot(bot)) return bot;
      const member = await memberFor(target, bot.users, log);
      // A DM is `chat.postMessage` to the member id: Slack opens the app's conversation with them.
      return typeof member === 'string' ? post(bot, member, message) : member;
    },
  };

  /**
   * A reaction on a person's message: `conversationId` is the Slack channel id
   * and `messageId` the message `ts`, as the inbound `created` event reported
   * them. Only as the app `asChannelKey` names; no key, an unknown key or an
   * unknown reaction is refused, never set through another app.
   */
  const react = async (
    conversationId: string,
    messageId: string,
    reaction: ConversationReaction,
    reactOpts: { asChannelKey: string },
  ): Promise<ConversationReactionOutcome> => {
    const key = typeof reactOpts?.asChannelKey === 'string' ? reactOpts.asChannelKey.trim() : '';
    if (key.length === 0) return unreachable('not_permitted', 'a reaction needs the Slack app it is set as; nothing was set');
    const bot = botFor(key);
    if (!isBot(bot)) return bot;
    const name = Object.hasOwn(SLACK_REACTION_NAMES, reaction) ? SLACK_REACTION_NAMES[reaction] : undefined;
    if (!name) return unreachable('channel_error', `Slack has no reaction '${String(reaction)}'`);
    if (!conversationId?.trim() || !messageId?.trim()) {
      return unreachable('channel_error', 'a reaction needs the Slack channel and the message ts');
    }
    try {
      await bot.reactions.addReaction(conversationId.trim(), messageId.trim(), name);
      return { outcome: 'reacted' };
    } catch (err) {
      return reactionFailure(err, log);
    }
  };

  const conversation: ConversationSendProvider = {
    channelType: SLACK_CHANNEL_TYPE,
    supports: SLACK_CONVERSATION_CAPABILITIES,
    sendToConversation(conversationId: string, message: TargetedMessage, sendOpts?: ConversationSendOptions) {
      const bot = botFor(sendOpts?.asChannelKey);
      if (!isBot(bot)) return Promise.resolve(bot);
      return post(bot, conversationId, message);
    },
    react,
  };

  return { targeted, conversation };
}
