// Events API webhooks behind the kernel's route stack (issue #20): Slack posts
// without an idaria session, and the kernel's global JSON parser runs before
// any plugin router. The routes must be registered as custom-auth raw-body
// routes beneath the manifest's public paths, and verify Slack's signature
// over the bytes as they arrived.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';

import {
  SLACK_AGENT_BOTS_PREFIX,
  SLACK_COMMANDS_PREFIX,
  SLACK_EVENTS_PREFIX,
  createRefusalLog,
  registerWebhookRoutes,
  type EventsApiRouterDeps,
  type WebhookRouteTargets,
} from '../src/eventsApiTransport.js';
import type { SlackSlashCommandPayload } from '../src/inbound.js';
import type { SlackChannel } from '../src/slackChannel.js';
import { createChannelState } from '../src/state.js';
import { declaredPublicPaths, kernelRoutes } from './kernelRoutes.js';

// Shaped like signing secrets, but not real ones.
const SECRET = 'test-signing-secret-not-real';
const AGENT_SECRET = 'test-agent-signing-secret-not-real';

function fakeChannel() {
  const events: unknown[] = [];
  const commands: SlackSlashCommandPayload[] = [];
  const channel = {
    ingest: async (e: unknown) => void events.push(e),
    ingestCommand: async (p: SlackSlashCommandPayload) => void commands.push(p),
  } as unknown as SlackChannel;
  return { channel, events, commands };
}

function deps(channel: SlackChannel, signingSecret = SECRET): EventsApiRouterDeps {
  return { signingSecret, channel, log: () => undefined, state: createChannelState() };
}

function signed(body: string, secret = SECRET, ts = String(Math.floor(Date.now() / 1000))): Record<string, string> {
  const sig = `v0=${createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex')}`;
  return { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig };
}

interface Harness {
  post(path: string, body: string, headers: Record<string, string>): Promise<{ status: number; text: string }>;
  close(): void;
}

async function harness(targets: WebhookRouteTargets, granted: readonly string[] = declaredPublicPaths()): Promise<Harness> {
  const kernel = kernelRoutes();
  registerWebhookRoutes(kernel.routes, targets);
  const server = await kernel.listen(granted);
  return {
    async post(path, body, headers) {
      const res = await fetch(`${server.base}${path}`, { method: 'POST', headers, body });
      return { status: res.status, text: await res.text() };
    },
    close: server.close,
  };
}

const JSON_TYPE = { 'content-type': 'application/json' };
const FORM_TYPE = { 'content-type': 'application/x-www-form-urlencoded' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('registration', () => {
  test('three custom-auth raw-body routes, exactly the declared public paths', () => {
    const kernel = kernelRoutes();
    registerWebhookRoutes(kernel.routes, { own: () => undefined, agentApp: () => undefined, log: () => undefined });
    assert.deepEqual(
      kernel.registrations.map((r) => [r.prefix, r.options.auth, r.options.body]),
      [
        [SLACK_EVENTS_PREFIX, 'custom', 'raw'],
        [SLACK_COMMANDS_PREFIX, 'custom', 'raw'],
        [SLACK_AGENT_BOTS_PREFIX, 'custom', 'raw'],
      ],
    );
    assert.deepEqual([...declaredPublicPaths()].sort(), kernel.registrations.map((r) => r.prefix).sort());
  });

  test('without the manifest declaration the kernel refuses the registration', () => {
    const kernel = kernelRoutes([]);
    assert.throws(() => registerWebhookRoutes(kernel.routes, { own: () => undefined, agentApp: () => undefined, log: () => undefined }), /public_paths/);
  });
});

describe('Events API through the kernel route stack', () => {
  test('url_verification is answered with the challenge', async () => {
    const { channel } = fakeChannel();
    const h = await harness({ own: () => deps(channel), agentApp: () => undefined, log: () => undefined });
    try {
      // Spacing Slack's JSON could have: the signature covers these bytes, not a re-serialisation.
      const body = '{"token": "x", "challenge": "test-challenge", "type": "url_verification"}';
      const res = await h.post(SLACK_EVENTS_PREFIX, body, { ...JSON_TYPE, ...signed(body) });
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(res.text), { challenge: 'test-challenge' });
    } finally {
      h.close();
    }
  });

  test('a signed event is acknowledged and ingested', async () => {
    const { channel, events } = fakeChannel();
    const h = await harness({ own: () => deps(channel), agentApp: () => undefined, log: () => undefined });
    try {
      const body = JSON.stringify({ type: 'event_callback', team_id: 'T1', event: { type: 'message', channel: 'C1', user: 'U1', text: 'hallo', ts: '1.1' } });
      const res = await h.post(SLACK_EVENTS_PREFIX, body, { ...JSON_TYPE, ...signed(body) });
      assert.equal(res.status, 200);
    } finally {
      h.close();
    }
    await tick();
    assert.equal(events.length, 1);
  });

  test('a signed slash command is acknowledged empty and ingested with its fields', async () => {
    const { channel, commands } = fakeChannel();
    const h = await harness({ own: () => deps(channel), agentApp: () => undefined, log: () => undefined });
    try {
      const body = new URLSearchParams({ command: '/agent', text: 'Mira', user_id: 'U1', channel_id: 'C1', response_url: 'https://hooks.slack.com/x' }).toString();
      const res = await h.post(SLACK_COMMANDS_PREFIX, body, { ...FORM_TYPE, ...signed(body) });
      assert.equal(res.status, 200);
      assert.equal(res.text, '');
    } finally {
      h.close();
    }
    await tick();
    assert.equal(commands.length, 1);
    assert.equal(commands[0]?.command, '/agent');
    assert.equal(commands[0]?.text, 'Mira');
    assert.equal(commands[0]?.response_url, 'https://hooks.slack.com/x');
  });

  test('a wrong signature is 401 and nothing is ingested', async () => {
    const { channel, events, commands } = fakeChannel();
    const h = await harness({ own: () => deps(channel), agentApp: () => undefined, log: () => undefined });
    try {
      const event = JSON.stringify({ type: 'event_callback', event: { type: 'message', channel: 'C1', ts: '1.1' } });
      const ev = await h.post(SLACK_EVENTS_PREFIX, event, { ...JSON_TYPE, ...signed(event, 'another-secret') });
      assert.equal(ev.status, 401);
      assert.deepEqual(JSON.parse(ev.text), { ok: false, error: 'request_not_verified' });
      const command = 'command=%2Fagent&text=Mira&user_id=U1&channel_id=C1';
      const cmd = await h.post(SLACK_COMMANDS_PREFIX, command, { ...FORM_TYPE, ...signed(command, 'another-secret') });
      assert.equal(cmd.status, 401);
      // Signed bytes and sent bytes differ (a re-serialised body): refused.
      const tampered = await h.post(SLACK_EVENTS_PREFIX, `${event} `, { ...JSON_TYPE, ...signed(event) });
      assert.equal(tampered.status, 401);
      const unsigned = await h.post(SLACK_EVENTS_PREFIX, event, JSON_TYPE);
      assert.equal(unsigned.status, 401);
    } finally {
      h.close();
    }
    await tick();
    assert.deepEqual(events, []);
    assert.deepEqual(commands, []);
  });

  test('an expired timestamp is 401, also with a correct signature', async () => {
    const { channel, events } = fakeChannel();
    const h = await harness({ own: () => deps(channel), agentApp: () => undefined, log: () => undefined });
    try {
      const body = '{"type":"url_verification","challenge":"c"}';
      const old = String(Math.floor(Date.now() / 1000) - 301);
      const res = await h.post(SLACK_EVENTS_PREFIX, body, { ...JSON_TYPE, ...signed(body, SECRET, old) });
      assert.equal(res.status, 401);
      const future = String(Math.floor(Date.now() / 1000) + 301);
      assert.equal((await h.post(SLACK_EVENTS_PREFIX, body, { ...JSON_TYPE, ...signed(body, SECRET, future) })).status, 401);
    } finally {
      h.close();
    }
    assert.deepEqual(events, []);
  });

  test('a malformed timestamp or a signature of the wrong shape is 401, never a skipped window or a 500', async () => {
    const { channel, events } = fakeChannel();
    const h = await harness({ own: () => deps(channel), agentApp: () => undefined, log: () => undefined });
    try {
      const body = '{"type":"url_verification","challenge":"c"}';
      for (const ts of ['abc', '1e3', '-5', ' 123', '1234567890123']) {
        assert.equal((await h.post(SLACK_EVENTS_PREFIX, body, { ...JSON_TYPE, ...signed(body, SECRET, ts) })).status, 401, ts);
      }
      const ts = String(Math.floor(Date.now() / 1000));
      for (const sig of ['v0=abc', 'abc', '']) {
        const res = await h.post(SLACK_EVENTS_PREFIX, body, { ...JSON_TYPE, 'x-slack-request-timestamp': ts, 'x-slack-signature': sig });
        assert.equal(res.status, 401, sig);
      }
    } finally {
      h.close();
    }
    assert.deepEqual(events, []);
  });

  test('url_verification through the stack marks the URL as verified', async () => {
    const { channel } = fakeChannel();
    const own = deps(channel);
    const h = await harness({ own: () => own, agentApp: () => undefined, log: () => undefined });
    try {
      const body = '{"type":"url_verification","challenge":"c"}';
      assert.notEqual(own.state.urlVerified, true);
      assert.equal((await h.post(SLACK_EVENTS_PREFIX, body, { ...JSON_TYPE, ...signed(body) })).status, 200);
      assert.equal(own.state.urlVerified, true);
    } finally {
      h.close();
    }
  });

  test('slash command form fields are decoded like Slack encodes them; a repeated key is one string', async () => {
    const { channel, commands } = fakeChannel();
    const h = await harness({ own: () => deps(channel), agentApp: () => undefined, log: () => undefined });
    try {
      const body = 'command=%2Fagent&text=sprich+mit+J%C3%BCrgen&text=Mira&user_id=U1&channel_id=C1';
      assert.equal((await h.post(SLACK_COMMANDS_PREFIX, body, { ...FORM_TYPE, ...signed(body) })).status, 200);
    } finally {
      h.close();
    }
    await tick();
    assert.equal(commands[0]?.command, '/agent');
    assert.equal(commands[0]?.text, 'Mira');
    const first = await (async () => {
      const { channel: c2, commands: cmds } = fakeChannel();
      const h2 = await harness({ own: () => deps(c2), agentApp: () => undefined, log: () => undefined });
      try {
        const body = 'command=%2Fagent&text=sprich+mit+J%C3%BCrgen&user_id=U1&channel_id=C1';
        await h2.post(SLACK_COMMANDS_PREFIX, body, { ...FORM_TYPE, ...signed(body) });
      } finally {
        h2.close();
      }
      await tick();
      return cmds[0]?.text;
    })();
    assert.equal(first, 'sprich mit Jürgen');
  });

  test('an app without a signing secret verifies nothing', async () => {
    const { channel } = fakeChannel();
    const h = await harness({ own: () => deps(channel, ''), agentApp: () => deps(channel, ''), log: () => undefined });
    try {
      const body = '{"type":"url_verification","challenge":"c"}';
      assert.equal((await h.post(SLACK_EVENTS_PREFIX, body, { ...JSON_TYPE, ...signed(body, '') })).status, 401);
      assert.equal((await h.post(`${SLACK_AGENT_BOTS_PREFIX}/uagent01/events`, body, { ...JSON_TYPE, ...signed(body, '') })).status, 401);
    } finally {
      h.close();
    }
  });

  test('a verified body that is not a JSON object is 400', async () => {
    const { channel } = fakeChannel();
    const h = await harness({ own: () => deps(channel), agentApp: () => undefined, log: () => undefined });
    try {
      for (const body of ['not json', '[1,2]', 'null']) {
        assert.equal((await h.post(SLACK_EVENTS_PREFIX, body, { ...JSON_TYPE, ...signed(body) })).status, 400, body);
      }
    } finally {
      h.close();
    }
  });

  test("an agent's app verifies with its own secret; an unknown app gets the same 401", async () => {
    const { channel, commands } = fakeChannel();
    const h = await harness({ own: () => undefined, agentApp: (m) => (m === 'uagent01' ? deps(channel, AGENT_SECRET) : undefined), log: () => undefined });
    try {
      const body = '{"type":"url_verification","challenge":"agent"}';
      const ok = await h.post(`${SLACK_AGENT_BOTS_PREFIX}/UAGENT01/events`, body, { ...JSON_TYPE, ...signed(body, AGENT_SECRET) });
      assert.equal(ok.status, 200);
      assert.deepEqual(JSON.parse(ok.text), { challenge: 'agent' });
      assert.equal((await h.post(`${SLACK_AGENT_BOTS_PREFIX}/uagent01/events`, body, { ...JSON_TYPE, ...signed(body) })).status, 401);
      const unknown = await h.post(`${SLACK_AGENT_BOTS_PREFIX}/uother01/events`, body, { ...JSON_TYPE, ...signed(body, AGENT_SECRET) });
      assert.equal(unknown.status, 401);
      assert.deepEqual(JSON.parse(unknown.text), { ok: false, error: 'request_not_verified' });
      const command = 'command=%2Fagent&text=&user_id=U1&channel_id=C1';
      assert.equal((await h.post(`${SLACK_AGENT_BOTS_PREFIX}/uagent01/commands`, command, { ...FORM_TYPE, ...signed(command, AGENT_SECRET) })).status, 200);
    } finally {
      h.close();
    }
    await tick();
    assert.equal(commands.length, 1);
  });

  test('Socket Mode: the routes exist and refuse with the same 401', async () => {
    const h = await harness({ own: () => undefined, agentApp: () => undefined, log: () => undefined });
    try {
      const body = '{"type":"url_verification","challenge":"c"}';
      const events = await h.post(SLACK_EVENTS_PREFIX, body, { ...JSON_TYPE, ...signed(body) });
      assert.equal(events.status, 401);
      assert.deepEqual(JSON.parse(events.text), { ok: false, error: 'request_not_verified' });
      assert.equal((await h.post(SLACK_COMMANDS_PREFIX, 'command=%2Fagent', { ...FORM_TYPE, ...signed('command=%2Fagent') })).status, 401);
    } finally {
      h.close();
    }
  });

  test('until the administrator grants the paths the kernel answers Slack 401', async () => {
    const { channel } = fakeChannel();
    const h = await harness({ own: () => deps(channel), agentApp: () => undefined, log: () => undefined }, []);
    try {
      const body = '{"type":"url_verification","challenge":"c"}';
      assert.equal((await h.post(SLACK_EVENTS_PREFIX, body, { ...JSON_TYPE, ...signed(body) })).status, 401);
    } finally {
      h.close();
    }
  });
});

describe('refusal log', () => {
  type Line = { level: string; message: string; context?: Record<string, unknown> };

  test('the path is logged without query string, cut to 200 characters', async () => {
    const lines: Line[] = [];
    const { channel } = fakeChannel();
    const h = await harness({ own: () => deps(channel), agentApp: () => undefined, log: (level, message, context) => void lines.push({ level, message, ...(context ? { context } : {}) }) });
    try {
      const body = '{"type":"url_verification","challenge":"c"}';
      await h.post(`${SLACK_EVENTS_PREFIX}?${'q'.repeat(4000)}=1`, body, { ...JSON_TYPE, ...signed(body, 'another-secret') });
      await h.post(`${SLACK_AGENT_BOTS_PREFIX}/${'u'.repeat(300)}/events`, body, { ...JSON_TYPE, ...signed(body) });
    } finally {
      h.close();
    }
    assert.deepEqual(lines.map((l) => [l.level, l.context?.['reason'], l.context?.['path']]), [
      ['warn', 'bad', `${SLACK_EVENTS_PREFIX}/`],
      ['warn', 'unknown_app', `${SLACK_AGENT_BOTS_PREFIX}/${'u'.repeat(300)}/events`.slice(0, 200)],
    ]);
  });

  test('per reason one warn line a minute with the count moved to debug since the last one', () => {
    const lines: Line[] = [];
    let clock = 1_000_000;
    const refuse = createRefusalLog((level, message, context) => void lines.push({ level, message, ...(context ? { context } : {}) }), () => clock);
    refuse('bad', '/a');
    refuse('bad', '/a');
    refuse('bad', '/a');
    refuse('stale', '/a');
    clock += 60_000;
    refuse('bad', '/a');
    assert.deepEqual(lines.map((l) => [l.level, l.context?.['reason'], l.context?.['suppressedSinceLastWarning']]), [
      ['warn', 'bad', 0],
      ['debug', 'bad', undefined],
      ['debug', 'bad', undefined],
      ['warn', 'stale', 0],
      ['warn', 'bad', 2],
    ]);
  });
});
