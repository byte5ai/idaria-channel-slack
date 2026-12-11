import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as channelSdk from '@idaria/channel-sdk';
import {
  resolveChannelRoute,
  type ChatAgent,
  type ChannelHandle,
  type CoreApi,
  type LogLevel,
} from '@idaria/channel-sdk';
import type { PluginContext, RoutinesIntegration } from '@idaria/plugin-api';

import { createAdminRouter } from './adminRouter.js';
import {
  createSlackAgentIdentityProvider,
  SlackAppFleet,
  startStoredAgentApps,
  type AgentAppDeps,
  type SlackAgentApp,
} from './agentApps.js';
import { registerWebhookRoutes, SLACK_EVENTS_PREFIX, type EventsApiRouterDeps } from './eventsApiTransport.js';
import { SlackOutbox } from './outbox.js';
import { SLACK_CHANNEL_TYPE } from './renderer.js';
import { SlackChannel, slackBotChannelKey } from './slackChannel.js';
import { connectionErrorCode, logPlatformError, platformErrorStatus, platformErrorText } from './platformErrorText.js';
import { createSlackPeopleDirectoryProvider } from './slackPeopleDirectory.js';
import { createSlackMeetingSource, createSlackReadinessProvider } from './slackReadiness.js';
import { createSlackRosterProvider, type SlackRosterProvider } from './slackRoster.js';
import { createTurnParticipants, type TurnContextLike } from './turnParticipants.js';
import { createSlackSendProviders } from './slackSendProviders.js';
import { SocketModeTransport } from './socketModeTransport.js';
import { createChannelState, patchState } from './state.js';
import { createSlackProactiveSend, createSlackRoutineTurn, ROUTINES_INTEGRATION_SERVICE } from './routines.js';
import { handleSlackTurn, type TurnDeps } from './turn.js';


/**
 * Channel-plugin entry. The kernel's dynamic channel resolver imports this
 * module and calls the exported `activate(ctx, core)` (ChannelPlugin "shape
 * 1"). Picks a transport from config — the **Events API** webhook when a public
 * base URL is configured (production-recommended), otherwise **Socket Mode**
 * (zero-infra fallback for local dev / behind-firewall installs) — mounts the
 * status admin UI, and returns a handle the kernel closes on
 * deactivate/uninstall.
 */
export async function activate(ctx: PluginContext, core: CoreApi): Promise<ChannelHandle> {
  const channelId = ctx.agentId;

  const botToken = await ctx.secrets.get('bot_token');
  if (!botToken) {
    throw new Error(
      '@idaria/channel-slack requires a Bot User OAuth Token (bot_token, xoxb-…) — configure it in the plugin setup',
    );
  }

  const publicBaseUrl = (ctx.config.get<string>('public_base_url') ?? '').trim();
  const mode: 'webhook' | 'socket' = publicBaseUrl ? 'webhook' : 'socket';

  // The transport's secret, checked before anything is registered: a
  // failed activation must leave no route behind.
  const signingSecret = mode === 'webhook' ? await ctx.secrets.get('signing_secret') : undefined;
  if (mode === 'webhook' && !signingSecret) {
    throw new Error(
      '@idaria/channel-slack: a public_base_url is set (Events API mode) but no signing_secret — add the Slack app Signing Secret in the plugin setup, or clear public_base_url to use Socket Mode',
    );
  }
  const appToken = mode === 'socket' ? await ctx.secrets.get('app_token') : undefined;
  if (mode === 'socket' && !appToken) {
    throw new Error(
      '@idaria/channel-slack: no public_base_url set (Socket Mode) but no app_token — add an App-Level Token (xapp-…, scope connections:write), or set public_base_url to use the Events API',
    );
  }
  const requestUrl = publicBaseUrl ? joinUrl(publicBaseUrl, SLACK_EVENTS_PREFIX) : undefined;

  const respondInChannels =
    ctx.config.get<string>('respond_in_channels') === 'all' ? 'all' : 'mention';
  const allowDms = ctx.config.get<boolean>('allow_dms') ?? true;
  const allowlist = parseAllowlist(ctx.config.get<string>('allowlist') ?? '');

  // The instance's singleton ChatAgent. Since S1 it answers nothing on a host
  // WITH a channel resolver (every turn uses the agent the resolver hands out,
  // also on `reject`); it serves only a host without one (single-agent /
  // Postgres-less instance). Prefers the SDK's getChatAgent() helper; falls
  // back to the raw 'chatAgent' service lookup.
  const agent = resolveChatAgent(ctx);
  if (!agent) {
    throw new Error(
      '@idaria/channel-slack: agent runtime unavailable (getChatAgent) — the agent runtime must be installed and active',
    );
  }

  // Triggers and routines (spec 2042 §5.12): published by the kernel only
  // with a database. Absent = agents cannot set triggers or routines here.
  const routines = ctx.services.get<RoutinesIntegration>(ROUTINES_INTEGRATION_SERVICE);

  // Who is in a channel, handed to the kernel per turn (audience floor, member
  // memory). Published by the kernel; absent = turns run without a roster.
  const turnContext = ctx.services.get<TurnContextLike>('turnContext');

  const state = createChannelState();
  state.mode = mode;
  const log = (level: LogLevel, message: string, context?: Record<string, unknown>) =>
    core.log(level, message, context);

  /**
   * One Slack app: the installation's own app, or an agent's own app (spec
   * 2042 §5.3). An agent app resolves every turn on its own key and answers
   * only as the agent whose identity it is; its answers carry no name line.
   * The outbox is the one emitter of everything an app says (see outbox.ts).
   */
  const buildApp = (appBotToken: string, agentBot: boolean, appState = state) => {
    // `let channel!` so the onMessage closure can reference the instance it is
    // attached to; the closure only fires once messages arrive.
    let channel!: SlackChannel;
    let outbox!: SlackOutbox;
    let roster!: SlackRosterProvider;
    const turnDeps = (): TurnDeps => ({
      route: (key, context) => resolveChannelRoute(ctx, SLACK_CHANNEL_TYPE, key, context),
      defaultAgent: agent,
      outbox,
      log,
      ...(agentBot ? { ownBotKey: () => channel.channelKey() } : {}),
      // The roster as this app sees it (an agent's app reads its own channels).
      ...(turnContext ? { withParticipants: createTurnParticipants(roster, turnContext) } : {}),
      // A trigger or routine the agent sets here delivers through this app.
      ...(routines
        ? { routineTurn: createSlackRoutineTurn(routines, channelId, () => (agentBot ? channel.channelKey() : undefined)) }
        : {}),
    });
    channel = new SlackChannel({
      channelId,
      botToken: appBotToken,
      log,
      state: appState,
      // An agent's app answers when addressed (mention, DM); "every message"
      // is the kernel's to hand out, or N agents would answer one message.
      policy: { respondInChannels: agentBot ? 'mention' : respondInChannels, allowDms, allowlist },
      onMessage: (turn) => handleSlackTurn(turnDeps(), turn),
      // Message record for the kernel (typed answers to a poll). Feature-detected.
      ...(core.emitConversationMessage
        ? { emitMessage: (event) => core.emitConversationMessage?.(event) }
        : {}),
      ...(core.reportConversationMessage
        ? { reportMessage: (event) => core.reportConversationMessage?.(event) ?? Promise.resolve({ answeredCard: false }) }
        : {}),
      ...(core.conversationDelivery
        ? {
            deliveryOf: (conversationId, channelKey) =>
              core.conversationDelivery?.(SLACK_CHANNEL_TYPE, conversationId, channelKey) ?? 'none',
          }
        : {}),
      // Members joining and leaving (and the bot added or present). Feature-detected.
      ...(core.emitConversationEvent
        ? { emitMembership: (event) => core.emitConversationEvent?.(event) }
        : {}),
      onMembershipChanged: (conversationId) => roster.forget(conversationId),
    });
    outbox = new SlackOutbox(channel, undefined, agentBot);
    roster = createSlackRosterProvider({ channel, log: (m) => core.log('warn', m) });
    return { channel, outbox, roster, send: { outbox, users: channel, reactions: channel } };
  };

  const own = buildApp(botToken, false);
  const channel = own.channel;
  const fleet = new SlackAppFleet({
    channelKey: () => channel.channelKey(),
    send: own.send,
    roster: own.roster,
    readiness: own.channel,
    botToken,
  });

  // People directory (Conductor human steps resolve "Max Mustermann" → his Slack
  // member id, which IS the channel binding key). Feature-detected: older kernels
  // have no registry and the plugin behaves exactly as before. Registered LAST,
  // after every fatal activation check — a provider must not outlive a failed
  // activation (the kernel only unregisters on deactivate).
  const registerPeopleDirectory = (): void => {
    core.registerPeopleDirectoryProvider?.(
      channelId,
      createSlackPeopleDirectoryProvider({ channel, log: (m) => core.log('warn', m) }),
    );
  };

  // Conversation roster (members of a channel / group DM) as the app
  // `asChannelKey` sees it. The kernel's audience floor reads it before an
  // agent answers in a group; without it a group gets no answer.
  const registerRoster = (): void => {
    core.registerRosterProvider?.(channelId, fleet.rosterProvider());
    // Readiness (spec 2043 §5.3, kernel #2091): is the app `asChannelKey`
    // names a member here, may it read every message, can it post?
    // Without it the kernel treats no Slack conversation as ready.
    core.registerReadinessProvider?.(channelId, createSlackReadinessProvider((key) => fleet.readinessFor(key), (line) => core.log('warn', line)));
    // Capability snapshot (spec 2043 §6.1): what a conversation delivers to
    // the kernel (text, edits, reactions with reactions:read). Without it the
    // kernel reports the text-only baseline.
    core.registerMeetingSourceProvider?.(channelId, createSlackMeetingSource((key) => fleet.readinessFor(key)));
  };

  // Proactive sends (Conductor DMs, posts into a conversation) through exactly
  // the app `asChannelKey` names; no key: the installation's own app.
  const registerSendProviders = (): void => {
    const { targeted, conversation } = createSlackSendProviders((key) => fleet.sendFor(key), (line) => core.log('warn', line));
    core.registerTargetedSendProvider?.(channelId, targeted);
    core.registerConversationSendProvider?.(channelId, conversation);
    // Trigger and routine deliveries go out through the app the conversation
    // came through: an agent's own app, or the installation's.
    // Removed again on close, so nothing is delivered through a closed channel.
    const dispose = routines?.publishProactiveSend(SLACK_CHANNEL_TYPE, createSlackProactiveSend((key) => fleet.sendFor(key)));
    if (typeof dispose === 'function') disposers.push(dispose);
  };

  // Status admin UI. idaria Admin renders this as an iframe (manifest
  // `admin_ui_path`); the UI fetches its JSON API with RELATIVE paths so it
  // resolves through the `/bot-api` rewrite.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const uiAssetsPath = path.resolve(here, '../assets/admin-ui');

  const disposers: Array<() => void> = [];
  let onReconnect: () => Promise<void>;

  disposers.push(
    ctx.routes.register(
      '/api/slack-channel/admin',
      createAdminRouter({
        uiAssetsPath,
        state,
        smokeMode: ctx.smokeMode,
        ...(requestUrl ? { requestUrl } : {}),
        onReconnect: () => onReconnect(),
      }),
    ),
  );

  // --- Agents' own apps (spec 2042 §5.3) --------------------------------
  // The same transport as the channel's own app. Needs the vault write
  // permission and a kernel that takes agent identities; without either,
  // agents keep `/agent`.
  const agentApps = async (): Promise<void> => {
    const secrets = ctx.secrets;
    if (!secrets.set || !secrets.delete) return;
    const appDeps: AgentAppDeps = {
      fleet,
      mode,
      secrets: {
        get: (key) => secrets.get(key),
        keys: () => secrets.keys(),
        set: (key, value) => secrets.set!(key, value),
        delete: (key) => secrets.delete!(key),
      },
      startAgentApp: async (credentials, identity) => {
        const appState = createChannelState();
        appState.mode = mode;
        const app = buildApp(credentials.bot_token, true, appState);
        await app.channel.init();
        const botKey = slackBotChannelKey(identity.botUserId);
        // Each app closes its OWN connection (the fleet closes a replaced app).
        let closeTransport = (): void => undefined;
        if (mode === 'socket' && credentials.app_token) {
          const transport = new SocketModeTransport({ appToken: credentials.app_token, channel: app.channel, log: core.log.bind(core), state: appState });
          transport.start();
          closeTransport = () => void transport.close();
        } else {
          patchState(appState, { status: 'connected' });
        }
        return {
          botKey,
          botUserId: identity.botUserId,
          name: identity.name,
          send: app.send,
          roster: app.roster,
          readiness: app.channel,
          signingSecret: credentials.signing_secret ?? '',
          channel: app.channel,
          state: appState,
          isMemberOf: (conversationId) => app.channel.isMemberOf(conversationId),
          status: () => (appState.status === 'connected' ? 'connected' : appState.status === 'error' ? 'error' : 'connecting'),
          close: async () => {
            closeTransport();
          },
        } satisfies SlackAgentAppRuntime;
      },
      log: (level, message) => core.log(level, message),
    };
    disposers.push(() => void fleet.closeAll());
    // In the background: Slack's token checks can exceed the activate budget.
    void startStoredAgentApps(appDeps).catch((err: unknown) =>
      core.log('warn', `slack agent apps could not be started: ${err instanceof Error ? err.message : String(err)}`),
    );
    if (typeof core.registerAgentIdentityProvider === 'function') {
      core.registerAgentIdentityProvider(channelId, createSlackAgentIdentityProvider(appDeps));
      core.log('info', 'slack agent apps: identity provider registered (one app per agent)');
    } else {
      core.log('info', 'kernel takes no agent identities — agents are reached through the shared app only');
    }
  };

  // --- Events API webhooks ----------------------------------------------
  // Slack posts without an idaria session, so the routes are registered with
  // `auth: 'custom'` + `body: 'raw'` beneath the manifest's
  // `permissions.public_paths` and check Slack's signature over the raw bytes
  // themselves. The administrator grants the paths; until then the kernel answers
  // Slack 401. Registered in both transports (see registerWebhookRoutes); only
  // Events API mode gives them an app to answer for.
  const ownWebhook: EventsApiRouterDeps | undefined = signingSecret
    ? { signingSecret, channel, log: core.log.bind(core), state }
    : undefined;
  disposers.push(
    ...registerWebhookRoutes(ctx.routes, {
      own: () => ownWebhook,
      agentApp: (member) => {
        if (mode !== 'webhook') return undefined;
        const app = fleet.agentAppByMember(member) as SlackAgentAppRuntime | undefined;
        return app ? { signingSecret: app.signingSecret, channel: app.channel, log: core.log.bind(core), state: app.state } : undefined;
      },
      log: core.log.bind(core),
    }),
  );

  if (mode === 'webhook') {
    await agentApps();

    // Learn identity + validate the bot token in the background; the webhook
    // route is already mounted so url_verification can pass immediately.
    onReconnect = () => initWebhook(channel, core, state);
    void initWebhook(channel, core, state);

    core.log('info', 'Slack channel activated in Events API (webhook) mode', {
      adminUi: '/api/slack-channel/admin/index.html',
      requestUrl,
      respondInChannels,
      allowDms,
      allowlisted: allowlist.size,
    });
    core.log(
      'info',
      `Slack Events API ready — set this Request URL in your Slack app (Event Subscriptions): ${requestUrl ?? ''}`,
    );

    registerPeopleDirectory();
    registerRoster();
    registerSendProviders();
    return { async close() { for (const d of disposers.reverse()) d(); } };
  }

  // Socket Mode fallback.
  if (!appToken) throw new Error('@idaria/channel-slack: app_token missing'); // checked above; narrows the type
  const transport = new SocketModeTransport({ appToken, channel, log: core.log.bind(core), state });
  onReconnect = () => transport.reconnect();
  transport.start();
  disposers.push(() => void transport.close());
  await agentApps();

  core.log('info', 'Slack channel activated in Socket Mode', {
    adminUi: '/api/slack-channel/admin/index.html',
    respondInChannels,
    allowDms,
    allowlisted: allowlist.size,
  });

  registerPeopleDirectory();
  registerRoster();
  registerSendProviders();
  return { async close() { for (const d of disposers.reverse()) d(); } };
}

/** An agent app with what its webhook needs. */
interface SlackAgentAppRuntime extends SlackAgentApp {
  readonly signingSecret: string;
  readonly channel: SlackChannel;
  readonly state: ReturnType<typeof createChannelState>;
}

/** Validate the bot token + resolve identity for webhook mode, mapping the
 *  outcome onto the connection status. */
export async function initWebhook(channel: SlackChannel, core: CoreApi, state: ReturnType<typeof createChannelState>): Promise<void> {
  try {
    patchState(state, { status: 'connecting', lastError: null });
    await channel.init();
    patchState(state, { status: 'connected' });
  } catch (err) {
    const code = connectionErrorCode(err, 'token_check_failed');
    patchState(state, { status: 'error', lastError: platformErrorText(code, platformErrorStatus(err)) });
    logPlatformError(code, 'Slack bot token validation failed', err, (line) => core.log('error', line));
  }
}

/**
 * Resolve the agent runtime's {@link ChatAgent}. Prefers the SDK helper
 * `getChatAgent(ctx)` (the blessed, typed path); falls back to the raw
 * service-registry lookup so the plugin also runs on a host whose
 * `@idaria/channel-sdk` predates the helper (the `chatAgent` service itself
 * has always been there). Accessed via the namespace so a missing export is
 * just `undefined` at runtime rather than a module-load error.
 */
function resolveChatAgent(ctx: PluginContext): ChatAgent | undefined {
  const helper = (channelSdk as { getChatAgent?: (c: PluginContext) => ChatAgent | undefined })
    .getChatAgent;
  if (helper) return helper(ctx);
  return ctx.services.get<{ agent: ChatAgent }>('chatAgent')?.agent;
}

/** Parse the comma-separated allowlist into a set of Slack channel / user ids. */
function parseAllowlist(raw: string): Set<string> {
  return new Set(
    raw
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0),
  );
}

function joinUrl(base: string, suffixPath: string): string {
  const trimmed = base.endsWith('/') ? base.slice(0, -1) : base;
  return `${trimmed}${suffixPath.startsWith('/') ? suffixPath : `/${suffixPath}`}`;
}
