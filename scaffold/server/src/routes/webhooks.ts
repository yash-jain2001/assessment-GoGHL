import express, { Router } from 'express';
import { config } from '../config.js';
import { recordInboundMessage, updateOutboundStatus } from '../services/conversations.js';
import { verifyPigeonSignature } from '../services/pigeon.js';
import type { OutboundStatus } from '../types.js';

export const webhooksRouter = Router();

const VALID_OUTBOUND_STATUS = new Set<OutboundStatus>(['sent', 'delivered', 'failed']);

webhooksRouter.post(
  '/pigeon',
  express.raw({ type: '*/*', limit: '1mb' }),
  async (req, res) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    const sig = req.header('x-pigeon-signature');

    const check = verifyPigeonSignature(sig, rawBody);
    if (!check.ok) {
      return res.status(401).json({ error: check.reason });
    }

    let event: unknown;
    try {
      event = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return res.status(400).json({ error: 'invalid json' });
    }

    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      return res.status(400).json({ error: 'invalid event payload' });
    }

    const ev = event as {
      id?: unknown;
      type?: unknown;
      workspace?: unknown;
      occurred_at?: unknown;
      data?: Record<string, unknown>;
    };

    const workspace = typeof ev.workspace === 'string' ? ev.workspace : '';
    if (!workspace || !config.pigeon.apiKeys[workspace]) {
      return res.status(200).json({ ok: true, ignored: 'unknown workspace' });
    }

    const data = ev.data && typeof ev.data === 'object' ? ev.data : {};

    try {
      if (ev.type === 'message.inbound') {
        const messageId = typeof data.message_id === 'string' ? data.message_id : '';
        const from = typeof data.from === 'string' ? data.from : '';
        const text = typeof data.text === 'string' ? data.text : '';
        const eventId = typeof ev.id === 'string' ? ev.id : messageId;
        const parsedTime = typeof ev.occurred_at === 'string' ? new Date(ev.occurred_at) : new Date();
        const occurredAt = Number.isNaN(parsedTime.getTime()) ? new Date() : parsedTime;

        if (!messageId || !from) {
          return res.status(400).json({ error: 'missing message_id or from' });
        }

        await recordInboundMessage({
          workspace,
          contact: from,
          messageId,
          eventId,
          text,
          occurredAt,
        });
        return res.status(200).json({ ok: true });
      }

      if (ev.type === 'message.status') {
        const clientRef = typeof data.client_ref === 'string' ? data.client_ref : '';
        const messageId = typeof data.message_id === 'string' ? data.message_id : undefined;
        const status = typeof data.status === 'string' ? (data.status as OutboundStatus) : undefined;

        if (clientRef && status && VALID_OUTBOUND_STATUS.has(status)) {
          await updateOutboundStatus({ workspace, clientRef, messageId, status });
        }
        return res.status(200).json({ ok: true });
      }

      // Unknown event types must return 2xx per PIGEON.md
      return res.status(200).json({ ok: true, ignored: 'unknown event type' });
    } catch (err) {
      console.error('webhook processing error:', err);
      return res.status(500).json({ error: 'internal error' });
    }
  }
);

webhooksRouter.use(
  (
    _err: unknown,
    _req: express.Request,
    res: express.Response,
    _next: express.NextFunction
  ) => {
    return res.status(400).json({ error: 'malformed request' });
  }
);
