import type {
  ConversationParticipant,
  ConversationRoster,
  ConversationRosterProvider,
  ConversationRosterRequest,
} from '@idaria/channel-sdk';

import { conversationTypeOf } from './conversationEvents.js';
import { logPlatformError, platformErrorStatus, platformErrorText } from './platformErrorText.js';
import { SLACK_CHANNEL_TYPE } from './renderer.js';
import { SLACKBOT_USER_ID } from './slackProfiles.js';

/** The slice of {@link SlackChannel} the roster needs. */
export interface SlackMembersSource {
  readonly selfUserId: string;
  conversationMembers(channel: string, max: number): Promise<{ memberIds: string[]; truncated: boolean }>;
  /** `users.info`, cached; never throws (an unknown member is `{}`). */
  senderProfile?(userId: string): Promise<{ isBot?: boolean; displayName?: string }>;
}

export interface SlackRosterDeps {
  channel: SlackMembersSource;
  log: (message: string) => void;
  /** Injected for tests. */
  now?: () => number;
}

/** The roster provider, plus a way to drop a conversation's cached read. */
export interface SlackRosterProvider extends ConversationRosterProvider {
  /** Members joined or left: the next read asks Slack again (also without `fresh`). */
  forget(conversationId: string): void;
}

/** A roster read is reused this long; `fresh: true` bypasses it. */
export const ROSTER_CACHE_TTL_MS = 30_000;
/** Members listed at most; more than this is reported `partial`. */
export const ROSTER_MAX_MEMBERS = 2_000;
/** Cached conversations kept at most (oldest dropped first). */
const ROSTER_CACHE_MAX_ENTRIES = 500;
/** Members whose profile is looked up per read (bots marked); beyond, isBot stays open. */
export const ROSTER_PROFILE_LOOKUPS_MAX = 300;
/** Parallel `users.info` lookups per read (the cache answers repeats). */
const ROSTER_PROFILE_CONCURRENCY = 8;

/** What `users.info` says about the members: which are apps or bots, and their display names. */
interface MemberProfiles {
  readonly bots: Set<string>;
  readonly names: Map<string, string>;
}

/** Own app, Slackbot and `users.info` is_bot are bots; a name comes from the same (cached) lookup. */
async function profilesOf(source: SlackMembersSource, memberIds: readonly string[]): Promise<MemberProfiles> {
  const bots = new Set<string>(memberIds.filter((id) => id === source.selfUserId || id === SLACKBOT_USER_ID));
  const names = new Map<string, string>();
  const lookup = source.senderProfile?.bind(source);
  if (!lookup) return { bots, names };
  const queue = memberIds.filter((id) => !bots.has(id)).slice(0, ROSTER_PROFILE_LOOKUPS_MAX);
  const worker = async (): Promise<void> => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        const profile = await lookup(id);
        if (profile.isBot === true) bots.add(id);
        if (profile.displayName) names.set(id, profile.displayName);
      } catch {
        // A failed lookup leaves the member a person (the safe direction for an audience check), unnamed.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(ROSTER_PROFILE_CONCURRENCY, queue.length) }, worker));
  return { bots, names };
}

const SLACK_USER_KIND = 'slack-user' as const;

/** Bot-scope names that make `conversations.members` work, by conversation kind. */
const SCOPE_BY_PREFIX: Readonly<Record<string, string>> = {
  C: 'channels:read',
  G: 'groups:read',
  D: 'im:read',
};

function apiErrorCode(err: unknown): string | undefined {
  const data = (err as { data?: { error?: unknown } } | undefined)?.data;
  return typeof data?.error === 'string' ? data.error : undefined;
}

function unknownRoster(channelId: string, readAt: string, why: RosterFailure): ConversationRoster {
  return {
    conversationType: conversationTypeOf(channelId),
    participants: [],
    partial: true,
    status: 'unknown',
    readAt,
    statusCode: why.code,
    statusDetail: why.detail,
  };
}

/** A failed read: this plugin's code and sentence, never Slack's words (ADR-0406). */
interface RosterFailure {
  readonly code: string;
  readonly detail: string;
}

/** Why a read failed, in words an administrator can act on. Slack's error code only selects the sentence. */
function failureOf(channelId: string, err: unknown): RosterFailure {
  switch (apiErrorCode(err)) {
    case 'missing_scope': {
      const scope = SCOPE_BY_PREFIX[channelId.charAt(0)] ?? 'channels:read';
      return {
        code: 'missing_scope',
        detail: `the Slack app lacks the ${scope} bot scope (conversations.members); mpim:read covers group DMs`,
      };
    }
    case 'not_in_channel':
      return { code: 'not_in_channel', detail: 'the bot is not a member of this channel, so Slack hides its members' };
    case 'channel_not_found':
      return { code: 'channel_unknown', detail: 'Slack does not know this conversation (or the bot cannot see it)' };
    default:
      return { code: 'member_list_failed', detail: platformErrorText('member_list_failed', platformErrorStatus(err)) };
  }
}

/**
 * Slack's {@link ConversationRosterProvider}: who is in a conversation, from
 * `conversations.members`. The kernel's audience floor (S2, fail-closed) needs
 * it before an agent answers in a group.
 *
 * Honest status, never a guess:
 *  - `complete`: Slack listed every member;
 *  - `partial`: the list stopped at {@link ROSTER_MAX_MEMBERS};
 *  - `unknown`: Slack refused (missing scope, bot not in the channel, ...), with
 *    the reason in `statusCode` / `statusDetail`.
 *
 * The member list holds ids only; `isBot` comes from `users.info` (cached):
 * this app, Slackbot and every other app or bot user (Jira, Giphy, another
 * agent's app) are marked, so a moderator never expects their vote. At
 * most {@link ROSTER_PROFILE_LOOKUPS_MAX} members are looked up per read; a
 * member beyond that, or whose lookup failed, stays a person.
 * A read is cached for {@link ROSTER_CACHE_TTL_MS}; `fresh: true` always asks
 * Slack, and a member joining or leaving drops the cached read
 * ({@link SlackRosterProvider.forget}). A failed read is never cached and never
 * `complete`: a failure on any page is `unknown`.
 * One provider per app: the plugin picks the app `asChannelKey` names before
 * it gets here (`SlackAppFleet.rosterProvider`).
 */
export function createSlackRosterProvider(deps: SlackRosterDeps): SlackRosterProvider {
  const now = deps.now ?? Date.now;
  const cache = new Map<string, { roster: ConversationRoster; at: number }>();
  /** Bumped by every forget(): a read that started before it is not cached (it may predate the change). */
  let generation = 0;

  const remember = (channelId: string, roster: ConversationRoster): void => {
    cache.delete(channelId);
    cache.set(channelId, { roster, at: now() });
    if (cache.size > ROSTER_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  };

  return {
    channelType: SLACK_CHANNEL_TYPE,
    forget(conversationId: string): void {
      generation += 1;
      cache.delete(conversationId.trim());
    },
    async getRoster(conversationId: string, opts?: ConversationRosterRequest) {
      const channelId = conversationId.trim();
      if (!channelId) return undefined;
      const hit = cache.get(channelId);
      if (!opts?.fresh && hit && now() - hit.at < ROSTER_CACHE_TTL_MS) return hit.roster;

      const readAt = new Date(now()).toISOString();
      const startedAt = generation;
      try {
        const { memberIds, truncated } = await deps.channel.conversationMembers(channelId, ROSTER_MAX_MEMBERS);
        const selfId = deps.channel.selfUserId;
        const { bots, names } = await profilesOf(deps.channel, memberIds);
        const participants: ConversationParticipant[] = memberIds.map((id) => {
          const displayName = names.get(id);
          return {
            userRef: { kind: SLACK_USER_KIND, id, ...(displayName ? { displayName } : {}) },
            ...(bots.has(id) ? { isBot: true } : {}),
          };
        });
        const roster: ConversationRoster = {
          conversationType: conversationTypeOf(channelId),
          participants,
          ...(selfId ? { self: { userRef: { kind: SLACK_USER_KIND, id: selfId }, isBot: true } } : {}),
          partial: truncated,
          status: truncated ? 'partial' : 'complete',
          readAt,
          ...(truncated
            ? {
                statusCode: 'member_list_truncated',
                statusDetail: `only the first ${String(ROSTER_MAX_MEMBERS)} members were read`,
              }
            : {}),
        };
        if (startedAt === generation) remember(channelId, roster);
        return roster;
      } catch (err) {
        const why = failureOf(channelId, err);
        logPlatformError('member_list_failed', `roster of ${channelId} unavailable (${why.code})`, err, deps.log);
        // Not cached: a missing scope fixed by the administrator must take effect at once.
        return unknownRoster(channelId, readAt, why);
      }
    },
  };
}
