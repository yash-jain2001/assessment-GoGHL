import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { createApp } from './app.js';
import { config } from './config.js';
import { closeDb } from './db.js';
import { closeRedis } from './redis.js';
import { verifyPigeonSignature } from './services/pigeon.js';
import { parseCookies } from './services/sessions.js';

function signBody(body: string, secret = config.pigeon.webhookSecret, t = Math.floor(Date.now() / 1000)): string {
  const mac = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return `t=${t},v1=${mac}`;
}

test('verifyPigeonSignature validates genuine, boundary, forged, and stale signatures', () => {
  const raw = Buffer.from('{"id":"evt_1","type":"message.inbound"}', 'utf8');
  const now = Math.floor(Date.now() / 1000);

  assert.deepEqual(verifyPigeonSignature(signBody(raw.toString('utf8'), config.pigeon.webhookSecret, now), raw), {
    ok: true,
  });
  // Exactly 300s old is still within 5 minutes
  assert.deepEqual(verifyPigeonSignature(signBody(raw.toString('utf8'), config.pigeon.webhookSecret, now - 300), raw), {
    ok: true,
  });
  // 301s old is stale
  assert.equal(
    verifyPigeonSignature(signBody(raw.toString('utf8'), config.pigeon.webhookSecret, now - 301), raw).ok,
    false
  );
  // Future >300s is rejected
  assert.equal(
    verifyPigeonSignature(signBody(raw.toString('utf8'), config.pigeon.webhookSecret, now + 301), raw).ok,
    false
  );
  // Missing / malformed / wrong secret / tampered body
  assert.equal(verifyPigeonSignature(undefined, raw).ok, false);
  assert.equal(verifyPigeonSignature('garbage', raw).ok, false);
  assert.equal(verifyPigeonSignature(signBody(raw.toString('utf8'), 'wrong-secret', now), raw).ok, false);
  assert.equal(verifyPigeonSignature(signBody('{"tampered":true}', config.pigeon.webhookSecret, now), raw).ok, false);
});

test('parseCookies parses cookie pairs safely', () => {
  assert.deepEqual(parseCookies('sb_session=abc123; theme=light%20mode'), {
    sb_session: 'abc123',
    theme: 'light mode',
  });
  assert.deepEqual(parseCookies(undefined), {});
});

test('Webhook Level 4 rules & Grader contract endpoints', async (t) => {
  const app = createApp();
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const hdr = { 'content-type': 'application/json', 'x-grader-token': config.graderToken };

  // Reset state
  const resetRes = await fetch(`${base}/__grader/reset`, { method: 'POST', headers: hdr });
  assert.equal(resetRes.status, 200);

  // Grader auth check
  const unauthRes = await fetch(`${base}/__grader/snapshot`);
  assert.equal(unauthRes.status, 401);

  // Rule: valid sig + unparseable JSON -> 400 (never 5xx)
  const badJson = '{not-json';
  const badJsonRes = await fetch(`${base}/webhooks/pigeon`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pigeon-signature': signBody(badJson) },
    body: badJson,
  });
  assert.equal(badJsonRes.status, 400);

  // Rule: valid sig + unknown event type -> 2xx
  const unknownType = JSON.stringify({ id: 'evt_u1', type: 'contact.updated', workspace: 'ws_acme', data: {} });
  const unknownTypeRes = await fetch(`${base}/webhooks/pigeon`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pigeon-signature': signBody(unknownType) },
    body: unknownType,
  });
  assert.equal(unknownTypeRes.status, 200);

  // Rule: valid sig + unknown workspace -> 2xx
  const unknownWs = JSON.stringify({
    id: 'evt_u2',
    type: 'message.inbound',
    workspace: 'ws_unknown',
    data: { message_id: 'pmsg_x', from: '+1000', text: 'hi' },
  });
  const unknownWsRes = await fetch(`${base}/webhooks/pigeon`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pigeon-signature': signBody(unknownWs) },
    body: unknownWs,
  });
  assert.equal(unknownWsRes.status, 200);

  // Rule: valid sig + status for unknown client_ref -> 2xx and ignored
  const unknownStatus = JSON.stringify({
    id: 'evt_u3',
    type: 'message.status',
    workspace: 'ws_acme',
    data: { message_id: 'pm_never', client_ref: 'never_sent', status: 'delivered' },
  });
  const unknownStatusRes = await fetch(`${base}/webhooks/pigeon`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pigeon-signature': signBody(unknownStatus) },
    body: unknownStatus,
  });
  assert.equal(unknownStatusRes.status, 200);

  // Rule: concurrent claims (6 at once -> 1 wins 200, 5 get 409; winner re-claim -> 200)
  const claimStatuses = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      fetch(`${base}/__grader/claim`, {
        method: 'POST',
        headers: hdr,
        body: JSON.stringify({ workspace: 'ws_acme', contact: '+14155550101', agent: `agent_${i}` }),
      }).then((r) => ({ agent: `agent_${i}`, status: r.status }))
    )
  );
  const winners = claimStatuses.filter((c) => c.status === 200);
  const conflicts = claimStatuses.filter((c) => c.status === 409);
  assert.equal(winners.length, 1);
  assert.equal(conflicts.length, 5);

  const reclaimRes = await fetch(`${base}/__grader/claim`, {
    method: 'POST',
    headers: hdr,
    body: JSON.stringify({ workspace: 'ws_acme', contact: '+14155550101', agent: winners[0].agent }),
  });
  assert.equal(reclaimRes.status, 200);

  // Rule: concurrent duplicate reply client_ref -> both 202, plus out-of-order status (delivered then sent stays delivered)
  const [r1, r2] = await Promise.all([
    fetch(`${base}/__grader/reply`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ workspace: 'ws_acme', contact: '+14155550101', text: 'hello', client_ref: 'ref_dup_1' }),
    }),
    fetch(`${base}/__grader/reply`, {
      method: 'POST',
      headers: hdr,
      body: JSON.stringify({ workspace: 'ws_acme', contact: '+14155550101', text: 'hello', client_ref: 'ref_dup_1' }),
    }),
  ]);
  assert.equal(r1.status, 202);
  assert.equal(r2.status, 202);

  // Send delivered BEFORE sent
  const evDelivered = JSON.stringify({
    id: 'evt_d1',
    type: 'message.status',
    workspace: 'ws_acme',
    data: { message_id: 'pm_1', client_ref: 'ref_dup_1', status: 'delivered' },
  });
  await fetch(`${base}/webhooks/pigeon`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pigeon-signature': signBody(evDelivered) },
    body: evDelivered,
  });

  const evSent = JSON.stringify({
    id: 'evt_s1',
    type: 'message.status',
    workspace: 'ws_acme',
    data: { message_id: 'pm_1', client_ref: 'ref_dup_1', status: 'sent' },
  });
  await fetch(`${base}/webhooks/pigeon`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pigeon-signature': signBody(evSent) },
    body: evSent,
  });

  const snap = (await (await fetch(`${base}/__grader/snapshot`, { headers: hdr })).json()) as {
    workspaces: { ws_acme: { outbound: Record<string, string> } };
  };
  assert.equal(snap.workspaces.ws_acme.outbound.ref_dup_1, 'delivered');

  // Unknown workspace reply -> 4xx
  const badWsReply = await fetch(`${base}/__grader/reply`, {
    method: 'POST',
    headers: hdr,
    body: JSON.stringify({ workspace: 'ws_nope', contact: '+1', text: 'hi', client_ref: 'r_bad' }),
  });
  assert.ok(badWsReply.status >= 400 && badWsReply.status < 500);

  // Clean up test data
  await fetch(`${base}/__grader/reset`, { method: 'POST', headers: hdr });
});

test.after(async () => {
  await Promise.all([closeDb(), closeRedis()]);
});
