// idaria ADR 0406: what Slack's errors say never travels upward; a code and a
// fixed sentence do, and the original is logged under the same code.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import express from 'express';

import { createAdminRouter } from '../src/adminRouter.js';
import { SlackOutbox } from '../src/outbox.js';
import { initWebhook } from '../src/plugin.js';
import type { SlackChannel } from '../src/slackChannel.js';
import { SocketModeTransport } from '../src/socketModeTransport.js';
import {
  connectionErrorCode,
  describeErrorForLog,
  PLATFORM_ERROR_TEXT,
  platformErrorText,
  type PlatformErrorCode,
} from '../src/platformErrorText.js';
import { createSlackPeopleDirectoryProvider } from '../src/slackPeopleDirectory.js';
import { createSlackReadinessProvider } from '../src/slackReadiness.js';
import { createSlackRosterProvider } from '../src/slackRoster.js';
import { createSlackSendProviders } from '../src/slackSendProviders.js';
import { createChannelState } from '../src/state.js';
import { RecordingSink } from './helpers.js';

const MARKER = 'MARKER https://hooks.slack.example/services/secret';
const slackError = (error: string): Error =>
  Object.assign(new Error(MARKER), { data: { ok: false, error: `${error}` } });
const UNKNOWN = 'MARKER_platform_code';

const clean = (value: unknown): void => {
  const text = JSON.stringify(value);
  assert.ok(!text.includes('MARKER') && !text.includes('secret'), text);
};

test('every sentence is fixed text without a URL', () => {
  for (const code of Object.keys(PLATFORM_ERROR_TEXT) as PlatformErrorCode[]) {
    assert.match(code, /^[a-z][a-z0-9_]*$/);
    assert.doesNotMatch(platformErrorText(code, 403), /:\/\//);
  }
});

test('the log line holds allow-listed fields and no Slack token', () => {
  const line = describeErrorForLog(
    Object.assign(new Error('bad xoxb-1111-2222-abcdef and xapp-1-A1-2-deadbeef'), {
      data: { error: 'invalid_auth', extra: 'BODY-SECRET' },
    }),
  );
  assert.match(line, /platformCode=invalid_auth message=bad <token> and <token>/);
  assert.doesNotMatch(line, /BODY-SECRET|xoxb|xapp/);
});

test('sends, lookups and reactions carry no Slack text; the log does', async () => {
  for (const error of [UNKNOWN, 'user_not_found', 'not_in_channel', 'missing_scope', 'no_permission']) {
    const logs: string[] = [];
    const fail = async (): Promise<never> => {
      throw slackError(error);
    };
    const providers = createSlackSendProviders(
      () => ({
        outbox: new SlackOutbox({ sendText: fail } as unknown as RecordingSink),
        users: { userIdByEmail: fail },
        reactions: { addReaction: fail },
      }),
      (line) => void logs.push(line),
    );
    const outcomes = [
      await providers.conversation.sendToConversation('C1', { text: 'x' }),
      await providers.targeted.sendToUser({ principalId: 'user:anna@example.com' }, { text: 'x' }),
      await providers.conversation.react!('C1', '1.1', 'acknowledge', { asChannelKey: 'slack-bot:u1' }),
    ];
    for (const out of outcomes) {
      assert.equal(out.outcome, 'unreachable', error);
      assert.match(out.outcome === 'unreachable' ? out.message : '', /code [a-z_]+\)$/);
      clean(out);
    }
    assert.equal(logs.filter((l) => l.includes('MARKER')).length, outcomes.length, error);
  }
});

test('roster, readiness and people search carry no Slack text, not even its error code', async () => {
  const logs: string[] = [];
  const log = (line: string): void => void logs.push(line);
  const fail = async (): Promise<never> => {
    throw slackError(UNKNOWN);
  };

  const roster = await createSlackRosterProvider({
    channel: { selfUserId: 'UBOT', conversationMembers: fail },
    log,
  }).getRoster('C1');
  assert.equal(roster?.statusCode, 'member_list_failed');
  clean(roster);

  const report = await createSlackReadinessProvider(
    () => ({ grantedScopes: [], conversationInfo: fail }),
    log,
  ).check('C1', { asChannelKey: 'slack-bot:u1' });
  assert.equal(report.missing[0]?.code, 'graph_error');
  clean(report);

  const people = await createSlackPeopleDirectoryProvider({ channel: { searchUsers: fail }, log }).search('anna', {
    limit: 5,
  });
  assert.equal(people.outcome, 'unavailable');
  clean(people);

  assert.equal(logs.filter((l) => l.includes('MARKER')).length, 3);
});

test('a rejected token is named by this plugin, anything else keeps the fallback code', () => {
  assert.equal(connectionErrorCode(slackError('invalid_auth'), 'connection_failed'), 'token_rejected');
  assert.equal(connectionErrorCode(slackError(UNKNOWN), 'connection_failed'), 'connection_failed');
});

test('the connection state the admin page shows carries no Slack text, in both modes', async () => {
  const logs: string[] = [];
  const channel = {
    init: async (): Promise<never> => {
      throw slackError(UNKNOWN);
    },
  } as unknown as SlackChannel;

  const webhook = createChannelState();
  await initWebhook(channel, { log: (_level: string, message: string) => void logs.push(message) } as never, webhook);
  assert.equal(webhook.lastError, platformErrorText('token_check_failed'));
  clean(webhook);

  const socket = createChannelState();
  new SocketModeTransport({
    appToken: 'xapp-test',
    channel,
    state: socket,
    log: (_level, message) => void logs.push(message),
  }).start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(socket.status, 'error');
  assert.equal(socket.lastError, platformErrorText('connection_failed'));
  clean(socket);

  assert.match(logs.join('\n'), /token_check_failed .*MARKER/);
  assert.match(logs.join('\n'), /connection_failed .*MARKER/);
});

test('a failing reconnect answers the admin page with a fixed sentence', async (t) => {
  t.mock.method(console, 'warn', () => undefined);
  const app = express();
  app.use(
    createAdminRouter({
      uiAssetsPath: '.',
      state: createChannelState(),
      smokeMode: false,
      onReconnect: async () => {
        throw new Error(MARKER);
      },
    }),
  );
  const server = app.listen(0);
  await once(server, 'listening');
  t.after(() => void server.close());
  const res = await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/reconnect`, {
    method: 'POST',
  });
  assert.equal(res.status, 500);
  const body = await res.json();
  assert.deepEqual(body, { ok: false, error: platformErrorText('reconnect_failed') });
});
