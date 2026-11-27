import { Router } from 'express';
import { config } from '../config.js';
import { getDb, resetIndexCache } from '../db.js';
import { getRedis } from '../redis.js';
import { claimConversation, queueOutboundReply } from '../services/conversations.js';
import type { ConversationDoc, InboundMessageDoc, OutboundMessageDoc } from '../types.js';

export const graderRouter = Router();

graderRouter.use((req, res, next) => {
  const token = req.header('x-grader-token');
  if (!token || token !== config.graderToken) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
});

graderRouter.post('/reset', async (_req, res) => {
  const db = await getDb();
  const redis = getRedis();

  await Promise.all([
    db.collection('conversations').deleteMany({}),
    db.collection('inbound_messages').deleteMany({}),
    db.collection('outbound_messages').deleteMany({}),
    db.collection('ws_events').deleteMany({}),
    db.collection('notes').deleteMany({}),
    db.collection('agent_keys').deleteMany({}),
  ]);
  resetIndexCache();

  // Clear Pigeon / WS sequence keys in Redis while keeping login sessions if desired
  const keys = await redis.keys('pigeon:*');
  const seqKeys = await redis.keys('ws:seq:*');
  const toDelete = [...keys, ...seqKeys];
  if (toDelete.length > 0) {
    await redis.del(...toDelete);
  }

  await getDb(); // recreate indexes
  res.json({ ok: true });
});

graderRouter.get('/snapshot', async (_req, res) => {
  const db = await getDb();

  const [conversations, inbound, outbound] = await Promise.all([
    db.collection<ConversationDoc>('conversations').find({}).toArray(),
    db
      .collection<InboundMessageDoc>('inbound_messages')
      .find({})
      .sort({ occurredAt: 1, messageId: 1 })
      .toArray(),
    db.collection<OutboundMessageDoc>('outbound_messages').find({}).toArray(),
  ]);

  const workspaces: Record<
    string,
    {
      contacts: Record<string, { inbound: string[]; assignee: string | null }>;
      outbound: Record<string, string>;
    }
  > = {};

  const ensureWs = (ws: string) => {
    if (!workspaces[ws]) {
      workspaces[ws] = { contacts: {}, outbound: {} };
    }
    return workspaces[ws];
  };

  for (const conv of conversations) {
    const ws = ensureWs(conv.workspace);
    ws.contacts[conv.contact] = { inbound: [], assignee: conv.assignee ?? null };
  }

  for (const msg of inbound) {
    const ws = ensureWs(msg.workspace);
    if (!ws.contacts[msg.contact]) {
      ws.contacts[msg.contact] = { inbound: [], assignee: null };
    }
    ws.contacts[msg.contact].inbound.push(msg.messageId);
  }

  for (const out of outbound) {
    const ws = ensureWs(out.workspace);
    ws.outbound[out.clientRef] = out.status;
  }

  res.json({ workspaces });
});

graderRouter.post('/reply', async (req, res) => {
  const body = (req.body || {}) as {
    workspace?: string;
    contact?: string;
    text?: string;
    client_ref?: string;
  };

  const result = await queueOutboundReply({
    workspace: String(body.workspace || ''),
    contact: String(body.contact || ''),
    text: String(body.text || ''),
    clientRef: String(body.client_ref || ''),
  });

  if (!result.ok) {
    return res.status(result.status).json({ error: result.error });
  }

  res.status(202).json({ ok: true, client_ref: body.client_ref });
});

graderRouter.post('/claim', async (req, res) => {
  const body = (req.body || {}) as {
    workspace?: string;
    contact?: string;
    agent?: string;
  };

  const workspace = String(body.workspace || '');
  const contact = String(body.contact || '');
  const agent = String(body.agent || '');

  if (!workspace || !contact || !agent) {
    return res.status(400).json({ error: 'workspace, contact, and agent are required' });
  }

  const result = await claimConversation({ workspace, contact, agent });
  if (!result.ok) {
    return res.status(result.reason === 'invalid_workspace' ? 400 : 409).json({ error: result.reason });
  }

  res.status(200).json({ ok: true, assignee: result.conversation.assignee });
});
