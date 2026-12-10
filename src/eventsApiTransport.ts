import { createHmac, timingSafeEqual } from 'node:crypto';

import express, { type Request, type Response, type Router } from 'express';
import type { RouteRegisterOptions, RoutesAccessor } from '@idaria/plugin-api';

import type { SlackEnvelopeBody, SlackSlashCommandPayload } from './inbound.js';
import { routeSlackEvent } from './eventRouter.js';
import type { SlackChannel } from './slackChannel.js';
import { errMessage } from './slackChannel.js';
import type { LogSink } from './logger.js';
import { patchState, type ChannelState } from './state.js';

export interface EventsApiRouterDeps {
  /** Slack app **Signing Secret** (Basic Information → App Credentials). An
   *  empty secret verifies nothing: every request is refused. */
  signingSecret: string;
  channel: SlackChannel;
  log: LogSink;
  state: ChannelState;
}

/** Where Slack posts. Each is its own route prefix: the kernel lets a route
 *  skip the session gate and read raw bytes only beneath a path the manifest
 *  declares in `permissions.public_paths`, and these three are declared. */
const SLACK_ROUTE_ROOT = '/api/slack';
export const SLACK_EVENTS_PREFIX = `${SLACK_ROUTE_ROOT}/events`;
export const SLACK_COMMANDS_PREFIX = `${SLACK_ROUTE_ROOT}/commands`;
export const SLACK_AGENT_BOTS_PREFIX = `${SLACK_ROUTE_ROOT}/agent-bots`;

/**
 * How every Slack webhook router is registered. Slack sends no idaria session
 * (`auth: 'custom'`: the router checks Slack's signature itself), and the
 * signature covers the bytes as they arrived (`body: 'raw'`: the kernel hands
 * them over as `req.rawBody` before its global JSON parser runs).
 */
export const SLACK_WEBHOOK_ROUTE_OPTIONS: RouteRegisterOptions = { auth: 'custom', body: 'raw' };

/** Slack rejects/ignores requests older than 5 minutes — same window we use to
 *  drop replays. */
const REPLAY_WINDOW_S = 300;

/** The one answer to a request whose signature did not verify. Which check
 *  failed goes to the log, not to the caller. */
const NOT_VERIFIED = { ok: false, error: 'request_not_verified' } as const;

/** Express request with the raw body bytes the kernel captured. */
interface RawBodyRequest extends Request {
  rawBody?: unknown;
}

/** Resolves the app a request is for; `undefined` = no app answers there. */
type DepsResolver = (req: Request) => EventsApiRouterDeps | undefined;

/** Why a request was refused. Logged, never answered. */
export type RefusalReason = 'unknown_app' | 'no_secret' | 'missing' | 'stale' | 'bad';

/** Records one refused request. */
export type RefusalLog = (reason: RefusalReason, path: string) => void;

/** At most one warn line per reason in this interval; the rest go to debug. */
const REFUSAL_WARN_INTERVAL_MS = 60_000;
/** Longest request path a refusal log line carries. */
const LOGGED_PATH_MAX = 200;

/**
 * The log of refused requests: the reason and the path without query string,
 * cut to {@link LOGGED_PATH_MAX} characters. Per reason at most one `warn` line
 * per minute, carrying how many were moved to `debug` since the last one.
 */
export function createRefusalLog(log: LogSink, now: () => number = Date.now): RefusalLog {
  const lastWarn = new Map<RefusalReason, { at: number; suppressed: number }>();
  return (reason, path) => {
    const shownPath = path.slice(0, LOGGED_PATH_MAX);
    const at = now();
    const previous = lastWarn.get(reason);
    if (previous && at - previous.at < REFUSAL_WARN_INTERVAL_MS) {
      lastWarn.set(reason, { at: previous.at, suppressed: previous.suppressed + 1 });
      log('debug', 'Slack request refused', { reason, path: shownPath });
      return;
    }
    lastWarn.set(reason, { at, suppressed: 0 });
    log('warn', 'Slack request refused', { reason, path: shownPath, suppressedSinceLastWarning: previous?.suppressed ?? 0 });
  };
}

/**
 * Events API transport — the production-recommended path. Slack POSTs signed
 * event deliveries to `<public_base_url>/api/slack/events` and slash commands
 * (`/agent`, form-encoded) to `<public_base_url>/api/slack/commands`. Each
 * router verifies the `X-Slack-Signature` HMAC over the raw body before it
 * parses a byte, answers the one-time `url_verification` challenge, then ACKs
 * within Slack's 3-second budget and dispatches asynchronously through
 * {@link routeSlackEvent} / {@link SlackChannel.ingestCommand} (orchestrator
 * turns far exceed 3s, so we never block the response on them).
 *
 * `resolve` returns `undefined` while no app listens (Socket Mode): the routes
 * stay registered and refuse every request like a failed signature.
 */
export function createEventsApiRouters(
  resolve: () => EventsApiRouterDeps | undefined,
  refusals: RefusalLog,
): { events: Router; commands: Router } {
  const events = express.Router();
  events.post('/', (req, res) => handleEvent(req, res, resolve(), refusals));
  const commands = express.Router();
  commands.post('/', (req, res) => handleCommand(req, res, resolve(), refusals));
  return { events, commands };
}

/**
 * Spec 2042 §5.3 — the Events API endpoints of agents' own Slack apps, one
 * router for all: `POST /<botUserId>/events` and `/<botUserId>/commands`
 * (registered at {@link SLACK_AGENT_BOTS_PREFIX}), each verified with that
 * app's OWN signing secret. A request for an app that is not running is
 * refused like a failed signature.
 */
export function createAgentBotsEventsRouter(
  lookup: (botUserId: string) => EventsApiRouterDeps | undefined,
  refusals: RefusalLog,
): Router {
  const resolve: DepsResolver = (req) => {
    const raw = req.params['botUserId'];
    // Slack shows member ids in capitals (U0ABC123); the key is lowercase.
    const member = typeof raw === 'string' ? raw.toLowerCase() : '';
    return /^[a-z0-9]{6,30}$/.test(member) ? lookup(member) : undefined;
  };
  const router = express.Router();
  router.post('/:botUserId/events', (req, res) => handleEvent(req, res, resolve(req), refusals));
  router.post('/:botUserId/commands', (req, res) => handleCommand(req, res, resolve(req), refusals));
  return router;
}

export interface WebhookRouteTargets {
  /** The installation's own app; `undefined` while it takes no webhooks (Socket Mode). */
  own: () => EventsApiRouterDeps | undefined;
  /** An agent's own app by member id (lowercase); `undefined` = none running. */
  agentApp: (member: string) => EventsApiRouterDeps | undefined;
  /** Where refused requests are logged (throttled, see {@link createRefusalLog}). */
  log: LogSink;
}

/**
 * Register the three Slack webhook routers with {@link SLACK_WEBHOOK_ROUTE_OPTIONS}
 * and return their disposers. Registered in BOTH transports: an operator may
 * have granted the declared public paths, and the kernel refuses to activate a
 * plugin whose granted path has no router behind it. In Socket Mode the
 * routers refuse every request.
 */
export function registerWebhookRoutes(routes: RoutesAccessor, targets: WebhookRouteTargets): Array<() => void> {
  const refusals = createRefusalLog(targets.log);
  const { events, commands } = createEventsApiRouters(targets.own, refusals);
  return [
    routes.register(SLACK_EVENTS_PREFIX, events, SLACK_WEBHOOK_ROUTE_OPTIONS),
    routes.register(SLACK_COMMANDS_PREFIX, commands, SLACK_WEBHOOK_ROUTE_OPTIONS),
    routes.register(SLACK_AGENT_BOTS_PREFIX, createAgentBotsEventsRouter(targets.agentApp, refusals), SLACK_WEBHOOK_ROUTE_OPTIONS),
  ];
}

/**
 * Verify, then hand back the verified bytes as text. Otherwise answer the one
 * neutral 401 and return `undefined`: an unknown app, a missing secret and a
 * bad signature look the same from outside, the reason goes to the log only.
 */
function verifiedBody(
  req: RawBodyRequest,
  res: Response,
  deps: EventsApiRouterDeps | undefined,
  refusals: RefusalLog,
): string | undefined {
  const verdict: SignatureVerdict = deps ? verifySignature(req, deps.signingSecret) : { ok: false, reason: 'unknown_app' };
  if (verdict.ok) return verdict.raw.toString('utf8');
  refusals(verdict.reason, `${req.baseUrl}${req.path}`);
  res.status(401).json(NOT_VERIFIED);
  return undefined;
}

function handleCommand(req: RawBodyRequest, res: Response, deps: EventsApiRouterDeps | undefined, refusals: RefusalLog): void {
  const text = verifiedBody(req, res, deps, refusals);
  if (text === undefined || !deps) return;
  const payload = Object.fromEntries(new URLSearchParams(text)) as unknown as SlackSlashCommandPayload;
  // Empty 200 within Slack's 3s budget (the user sees nothing); the answer
  // follows ephemerally through the command's response_url.
  res.status(200).end();
  if (!deps.state.urlVerified) patchState(deps.state, { urlVerified: true });
  void deps.channel.ingestCommand(payload).catch((err: unknown) => {
    deps.log('error', 'Slack slash command ingest failed', { error: errMessage(err) });
  });
}

function handleEvent(req: RawBodyRequest, res: Response, deps: EventsApiRouterDeps | undefined, refusals: RefusalLog): void {
  const text = verifiedBody(req, res, deps, refusals);
  if (text === undefined || !deps) return;
  const body = parseEnvelope(text);
  if (!body) {
    deps.log('warn', 'Slack Events API delivery refused: body is not a JSON object');
    res.status(400).json({ ok: false, error: 'malformed_body' });
    return;
  }

  // One-time URL verification handshake — echo the challenge back.
  if (body.type === 'url_verification' && typeof body.challenge === 'string') {
    patchState(deps.state, { urlVerified: true });
    deps.log('info', 'Slack Events API url_verification handshake passed');
    res.json({ challenge: body.challenge });
    return;
  }

  if (body.type !== 'event_callback' || !body.event) {
    // Ack anything else (rate-limit notices, unsubscribed types) so Slack
    // does not retry.
    res.json({ ok: true });
    return;
  }

  // Ack FIRST (within Slack's 3s budget), then process asynchronously.
  res.json({ ok: true });
  if (!deps.state.urlVerified) patchState(deps.state, { urlVerified: true });

  void routeSlackEvent(deps.channel, body.event, body.team_id).catch((err: unknown) => {
    deps.log('error', 'Slack Events API ingest failed', { error: errMessage(err) });
  });
}

type EventEnvelope = Partial<SlackEnvelopeBody> & { challenge?: unknown };

/** The verified bytes as a JSON object, or `undefined`. */
function parseEnvelope(text: string): EventEnvelope | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as EventEnvelope) : undefined;
  } catch {
    return undefined;
  }
}

type SignatureVerdict = { ok: true; raw: Buffer } | { ok: false; reason: RefusalReason };

/**
 * Verify Slack's request signature: `v0=HMAC_SHA256(signingSecret, "v0:<ts>:<rawBody>")`
 * compared in constant time, with a ±5-minute replay window on the timestamp.
 * Without a signing secret nothing verifies (an empty HMAC key is forgeable),
 * and without the raw bytes nothing verifies either: the route must be
 * registered with `body: 'raw'`, a re-serialised `req.body` is never signed.
 */
function verifySignature(req: RawBodyRequest, signingSecret: string): SignatureVerdict {
  if (!signingSecret) return { ok: false, reason: 'no_secret' };
  const ts = req.header('x-slack-request-timestamp');
  const sig = req.header('x-slack-signature');
  const raw = req.rawBody;
  if (!ts || !sig || !Buffer.isBuffer(raw)) return { ok: false, reason: 'missing' };

  if (!/^\d{1,12}$/.test(ts)) return { ok: false, reason: 'missing' };
  if (Math.abs(Date.now() / 1000 - Number(ts)) > REPLAY_WINDOW_S) return { ok: false, reason: 'stale' };

  const hmac = createHmac('sha256', signingSecret);
  hmac.update(`v0:${ts}:`);
  hmac.update(raw);
  const expected = `v0=${hmac.digest('hex')}`;
  return timingSafeEqualStr(expected, sig) ? { ok: true, raw } : { ok: false, reason: 'bad' };
}

/** Length-checked constant-time string compare. */
function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}
