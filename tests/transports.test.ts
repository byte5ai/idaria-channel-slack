import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';

import { registerWebhookRoutes } from '../src/eventsApiTransport.js';
import type { SlackSlashCommandPayload } from '../src/inbound.js';
import type { SlackChannel } from '../src/slackChannel.js';
import { routeSocketEnvelope } from '../src/socketModeTransport.js';
import { createChannelState } from '../src/state.js';
import { declaredPublicPaths, kernelRoutes } from './kernelRoutes.js';

const SECRET = 'signing-secret';

function fakeChannel() {
  const events: unknown[] = [];
  const commands: SlackSlashCommandPayload[] = [];
  const others: unknown[] = [];
  const channel = {
    ingest: async (e: unknown) => void events.push(e),
    ingestEdit: async (e: unknown) => void others.push(e),
    ingestDeletion: async (e: unknown) => void others.push(e),
    ingestReaction: async (e: unknown) => void others.push(e),
    ingestMembership: async (e: unknown) => void others.push(e),
    ingestCommand: async (p: SlackSlashCommandPayload) => void commands.push(p),
  } as unknown as SlackChannel;
  return { channel, events, commands, others };
}

/** The plugin's webhook routes behind the kernel's route stack, paths granted. */
async function withServer<T>(channel: SlackChannel, run: (base: string) => Promise<T>): Promise<T> {
  const kernel = kernelRoutes();
  const deps = { signingSecret: SECRET, channel, log: () => undefined, state: createChannelState() };
  registerWebhookRoutes(kernel.routes, { own: () => deps, agentApp: () => undefined, log: () => undefined });
  const server = await kernel.listen(declaredPublicPaths());
  try {
    return await run(server.base);
  } finally {
    server.close();
  }
}

function signed(body: string, ts = String(Math.floor(Date.now() / 1000)), secret = SECRET): Record<string, string> {
  const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
  return { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig };
}

test('a signed form-encoded /agent command is acknowledged empty and ingested', async () => {
  const { channel, commands } = fakeChannel();
  const body = new URLSearchParams({ command: '/agent', text: 'Mira', user_id: 'U1', channel_id: 'C1', trigger_id: 't1' }).toString();
  await withServer(channel, async (base) => {
    const res = await fetch(`${base}/api/slack/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...signed(body) },
      body,
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '');
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(commands[0]?.command, '/agent');
  assert.equal(commands[0]?.text, 'Mira');
});

test('a command with a bad signature or a stale timestamp is refused and not ingested', async () => {
  const { channel, commands } = fakeChannel();
  const body = 'command=%2Fagent&text=Mira&user_id=U1&channel_id=C1';
  await withServer(channel, async (base) => {
    const headers = { 'content-type': 'application/x-www-form-urlencoded' };
    const bad = await fetch(`${base}/api/slack/commands`, { method: 'POST', headers: { ...headers, ...signed(body, undefined, 'other') }, body });
    assert.equal(bad.status, 401);
    const stale = await fetch(`${base}/api/slack/commands`, { method: 'POST', headers: { ...headers, ...signed(body, '1000') }, body });
    assert.equal(stale.status, 401);
  });
  assert.deepEqual(commands, []);
});

test('Socket Mode: slash_commands envelopes go to ingestCommand, events_api message events to ingest', async () => {
  const { channel, events, commands } = fakeChannel();
  await routeSocketEnvelope(channel, 'slash_commands', { command: '/agent', text: '', user_id: 'U1', channel_id: 'C1' });
  // The payload of an events_api envelope is an event_callback, not "events_api".
  await routeSocketEnvelope(channel, 'events_api', { type: 'event_callback', team_id: 'T1', event: { type: 'message', channel: 'C1', ts: '1.1' } });
  await routeSocketEnvelope(channel, 'events_api', { type: 'event_callback', event: { type: 'reaction_added' } });
  await routeSocketEnvelope(channel, 'interactive', { type: 'block_actions' });
  await routeSocketEnvelope(channel, undefined, undefined);
  assert.equal(commands.length, 1);
  assert.equal(events.length, 1);
});

test('routeSlackEvent: edits, deletions, reactions and membership go to their handlers; unknown types are ignored', async () => {
  const { channel, events, others } = fakeChannel();
  const route = (event: unknown) => routeSocketEnvelope(channel, 'events_api', { type: 'event_callback', team_id: 'T1', event });
  await route({ type: 'message', subtype: 'message_changed', channel: 'C1', ts: '2.0', message: { user: 'U1', ts: '1.1', text: 'B', edited: { ts: '2.0' } } });
  await route({ type: 'message', subtype: 'message_deleted', channel: 'C1', ts: '3.0', deleted_ts: '1.1' });
  await route({ type: 'reaction_removed', user: 'U1', reaction: '+1', item: { type: 'message', channel: 'C1', ts: '1.1' } });
  await route({ type: 'member_joined_channel', user: 'U5', channel: 'C1' });
  await route({ type: 'member_left_channel', user: 'U5', channel: 'C1' });
  await route({ type: 'channel_rename', channel: { id: 'C1' } });
  await route({ type: 'message', ts: '1.1' }); // no channel: dropped
  assert.equal(events.length, 0);
  assert.deepEqual(others.map((e) => (e as { subtype?: string; type: string }).subtype ?? (e as { type: string }).type), [
    'message_changed',
    'message_deleted',
    'reaction_removed',
    'member_joined_channel',
    'member_left_channel',
  ]);
});

test('Events API: a member_joined_channel delivery is routed to ingestMembership', async () => {
  const { channel, others } = fakeChannel();
  const body = JSON.stringify({ type: 'event_callback', team_id: 'T1', event: { type: 'member_joined_channel', user: 'U5', channel: 'C1', event_ts: '9.9' } });
  await withServer(channel, async (base) => {
    const res = await fetch(`${base}/api/slack/events`, { method: 'POST', headers: { 'content-type': 'application/json', ...signed(body) }, body });
    assert.equal(res.status, 200);
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(others.length, 1);
});
