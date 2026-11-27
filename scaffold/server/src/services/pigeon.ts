import crypto from 'node:crypto';
import { config } from '../config.js';

const MAX_WEBHOOK_AGE_SECONDS = 300;

export function verifyPigeonSignature(
  signatureHeader: string | undefined,
  rawBody: Buffer
): { ok: true } | { ok: false; reason: string } {
  if (!signatureHeader) {
    return { ok: false, reason: 'missing signature' };
  }

  let timestampStr: string | undefined;
  let v1Hex: string | undefined;

  for (const part of signatureHeader.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key === 't') timestampStr = val;
    else if (key === 'v1') v1Hex = val;
  }

  if (!timestampStr || !v1Hex || !/^\d+$/.test(timestampStr) || !/^[0-9a-f]+$/i.test(v1Hex)) {
    return { ok: false, reason: 'malformed signature' };
  }

  const timestamp = Number(timestampStr);
  const nowSec = Math.floor(Date.now() / 1000);

  const expectedHex = crypto
    .createHmac('sha256', config.pigeon.webhookSecret)
    .update(`${timestampStr}.${rawBody.toString('utf8')}`)
    .digest('hex');

  const actualBuf = Buffer.from(v1Hex.toLowerCase(), 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: 'invalid signature' };
  }

  if (nowSec - timestamp > MAX_WEBHOOK_AGE_SECONDS || timestamp - nowSec > MAX_WEBHOOK_AGE_SECONDS) {
    return { ok: false, reason: 'stale timestamp' };
  }

  return { ok: true };
}

export interface PigeonSendResult {
  kind: 'accepted' | 'rate_limited' | 'unavailable' | 'bad_request';
  pigeonMessageId?: string;
  retryAfterSeconds?: number;
  error?: string;
}

export async function sendViaPigeon(params: {
  workspace: string;
  to: string;
  text: string;
  clientRef: string;
}): Promise<PigeonSendResult> {
  const apiKey = config.pigeon.apiKeys[params.workspace];
  if (!apiKey) {
    return { kind: 'bad_request', error: 'unknown workspace' };
  }

  const ctl = new AbortController();
  const timeout = setTimeout(() => ctl.abort(), 7000);

  try {
    const res = await fetch(`${config.pigeon.url}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        'idempotency-key': `${params.workspace}:${params.clientRef}`,
      },
      body: JSON.stringify({
        to: params.to,
        text: params.text,
        client_ref: params.clientRef,
      }),
      signal: ctl.signal,
    });

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after') || '2');
      return {
        kind: 'rate_limited',
        retryAfterSeconds: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 2,
      };
    }

    if (res.status >= 500) {
      return { kind: 'unavailable', error: `pigeon ${res.status}` };
    }

    if (res.status >= 400) {
      const txt = await res.text().catch(() => '');
      return { kind: 'bad_request', error: `pigeon ${res.status}: ${txt}` };
    }

    const body = (await res.json()) as { id?: string };
    return { kind: 'accepted', pigeonMessageId: body.id };
  } catch (err) {
    return { kind: 'unavailable', error: err instanceof Error ? err.message : 'network error' };
  } finally {
    clearTimeout(timeout);
  }
}
