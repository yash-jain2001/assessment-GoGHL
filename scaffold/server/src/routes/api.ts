import crypto from 'node:crypto';
import { Router } from 'express';
import { getDb } from '../db.js';
import {
  claimConversation,
  queueOutboundReply,
  setConversationStatus,
} from '../services/conversations.js';
import { publishWorkspaceEvent } from '../services/events.js';
import {
  requireAuth,
  requireWorkspaceMember,
  type AuthenticatedRequest,
} from '../services/sessions.js';
import type { ConversationDoc, InboundMessageDoc, OutboundMessageDoc } from '../types.js';

export const apiRouter = Router();

apiRouter.use(requireAuth);

apiRouter.get('/me', (req: AuthenticatedRequest, res) => {
  const user = req.user!;
  res.json({
    sub: user.sub,
    name: user.name,
    email: user.email,
    workspaces: user.workspaces,
  });
});

apiRouter.get('/conversations', requireWorkspaceMember, async (req: AuthenticatedRequest, res) => {
  const workspace = String(req.query.workspace);
  const statusFilter = typeof req.query.status === 'string' ? req.query.status : 'all';
  const limit = Math.min(100, Math.max(1, Number(req.query.limit || 50)));
  const cursorRaw = typeof req.query.cursor === 'string' ? req.query.cursor : '';

  const db = await getDb();
  const filter: Record<string, unknown> = { workspace };
  if (statusFilter === 'open' || statusFilter === 'closed') {
    filter.status = statusFilter;
  }
  if (cursorRaw) {
    const cursorDate = new Date(cursorRaw);
    if (!Number.isNaN(cursorDate.getTime())) {
      filter.lastMessageAt = { $lt: cursorDate };
    }
  }

  const docs = await db
    .collection<ConversationDoc>('conversations')
    .find(filter)
    .sort({ lastMessageAt: -1, contact: 1 })
    .limit(limit + 1)
    .toArray();

  const hasMore = docs.length > limit;
  const page = hasMore ? docs.slice(0, limit) : docs;
  const nextCursor = hasMore ? page[page.length - 1].lastMessageAt.toISOString() : null;

  const contacts = page.map((c) => c.contact);
  const [latestInbound, latestOutbound] = contacts.length
    ? await Promise.all([
        db
          .collection<InboundMessageDoc>('inbound_messages')
          .aggregate<{ _id: string; text: string; occurredAt: Date }>([
            { $match: { workspace, contact: { $in: contacts } } },
            { $sort: { occurredAt: -1 } },
            { $group: { _id: '$contact', text: { $first: '$text' }, occurredAt: { $first: '$occurredAt' } } },
          ])
          .toArray(),
        db
          .collection<OutboundMessageDoc>('outbound_messages')
          .aggregate<{ _id: string; text: string; createdAt: Date; status: string }>([
            { $match: { workspace, contact: { $in: contacts } } },
            { $sort: { createdAt: -1 } },
            {
              $group: {
                _id: '$contact',
                text: { $first: '$text' },
                createdAt: { $first: '$createdAt' },
                status: { $first: '$status' },
              },
            },
          ])
          .toArray(),
      ])
    : [[], []];

  const inMap = new Map(latestInbound.map((x) => [x._id, x]));
  const outMap = new Map(latestOutbound.map((x) => [x._id, x]));

  const conversations = page.map((c) => {
    const lastIn = inMap.get(c.contact);
    const lastOut = outMap.get(c.contact);
    let lastPreview: { text: string; direction: 'inbound' | 'outbound'; at: string } | null = null;
    if (lastIn && lastOut) {
      lastPreview =
        lastIn.occurredAt >= lastOut.createdAt
          ? { text: lastIn.text, direction: 'inbound', at: lastIn.occurredAt.toISOString() }
          : { text: lastOut.text, direction: 'outbound', at: lastOut.createdAt.toISOString() };
    } else if (lastIn) {
      lastPreview = { text: lastIn.text, direction: 'inbound', at: lastIn.occurredAt.toISOString() };
    } else if (lastOut) {
      lastPreview = { text: lastOut.text, direction: 'outbound', at: lastOut.createdAt.toISOString() };
    }

    return {
      workspace: c.workspace,
      contact: c.contact,
      assignee: c.assignee ?? null,
      status: c.status,
      lastMessageAt: c.lastMessageAt.toISOString(),
      lastPreview,
    };
  });

  res.json({ conversations, nextCursor });
});

apiRouter.get('/conversations/:contact/messages', requireWorkspaceMember, async (req: AuthenticatedRequest, res) => {
  const workspace = String(req.query.workspace);
  const contact = decodeURIComponent(String(req.params.contact));
  const db = await getDb();

  const [conversation, inbound, outbound] = await Promise.all([
    db.collection<ConversationDoc>('conversations').findOne({ workspace, contact }),
    db
      .collection<InboundMessageDoc>('inbound_messages')
      .find({ workspace, contact })
      .sort({ occurredAt: 1, messageId: 1 })
      .toArray(),
    db
      .collection<OutboundMessageDoc>('outbound_messages')
      .find({ workspace, contact })
      .sort({ createdAt: 1 })
      .toArray(),
  ]);

  const messages = [
    ...inbound.map((m) => ({
      id: m.messageId,
      direction: 'inbound' as const,
      text: m.text,
      at: m.occurredAt.toISOString(),
      sortMs: m.occurredAt.getTime(),
    })),
    ...outbound.map((m) => ({
      id: m.clientRef,
      client_ref: m.clientRef,
      direction: 'outbound' as const,
      text: m.text,
      status: m.status,
      at: m.createdAt.toISOString(),
      sortMs: m.createdAt.getTime(),
    })),
  ].sort((a, b) => a.sortMs - b.sortMs || (a.id < b.id ? -1 : 1));

  res.json({
    conversation: conversation
      ? {
          workspace: conversation.workspace,
          contact: conversation.contact,
          assignee: conversation.assignee ?? null,
          status: conversation.status,
          lastMessageAt: conversation.lastMessageAt.toISOString(),
        }
      : null,
    messages: messages.map(({ sortMs: _omit, ...rest }) => rest),
  });
});

apiRouter.post('/conversations/:contact/claim', requireWorkspaceMember, async (req: AuthenticatedRequest, res) => {
  const workspace = String(req.body?.workspace || req.query.workspace || '');
  const contact = decodeURIComponent(String(req.params.contact));
  const agent = req.user!.sub;

  const result = await claimConversation({ workspace, contact, agent });
  if (!result.ok) {
    return res.status(result.reason === 'invalid_workspace' ? 400 : 409).json({ error: result.reason });
  }
  res.json({
    conversation: {
      workspace: result.conversation.workspace,
      contact: result.conversation.contact,
      assignee: result.conversation.assignee,
      status: result.conversation.status,
    },
  });
});

apiRouter.post('/conversations/:contact/status', requireWorkspaceMember, async (req: AuthenticatedRequest, res) => {
  const workspace = String(req.body?.workspace || req.query.workspace || '');
  const contact = decodeURIComponent(String(req.params.contact));
  const nextStatus = req.body?.status === 'closed' ? 'closed' : req.body?.status === 'open' ? 'open' : null;

  if (!nextStatus) {
    return res.status(400).json({ error: 'status must be open or closed' });
  }

  const updated = await setConversationStatus({ workspace, contact, status: nextStatus });
  if (!updated) {
    return res.status(404).json({ error: 'conversation not found' });
  }

  await publishWorkspaceEvent(workspace, {
    type: 'conversation.assigned',
    contact,
    assignee: updated.assignee ?? null,
    status: updated.status,
  });

  res.json({
    conversation: {
      workspace: updated.workspace,
      contact: updated.contact,
      assignee: updated.assignee ?? null,
      status: updated.status,
    },
  });
});

apiRouter.post('/conversations/:contact/reply', requireWorkspaceMember, async (req: AuthenticatedRequest, res) => {
  const workspace = String(req.body?.workspace || req.query.workspace || '');
  const contact = decodeURIComponent(String(req.params.contact));
  const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
  const clientRef =
    typeof req.body?.client_ref === 'string' && req.body.client_ref
      ? req.body.client_ref
      : `ref_${crypto.randomUUID()}`;

  if (!text) {
    return res.status(400).json({ error: 'text is required' });
  }

  const result = await queueOutboundReply({ workspace, contact, text, clientRef });
  if (!result.ok) {
    return res.status(result.status).json({ error: result.error });
  }

  res.status(202).json({ ok: true, client_ref: clientRef, status: 'queued' });
});

apiRouter.post('/keys/public', requireWorkspaceMember, async (req: AuthenticatedRequest, res) => {
  const workspace = String(req.body?.workspace || req.query.workspace || '');
  const jwk = req.body?.publicKeyJwk as Record<string, unknown> | undefined;
  if (
    !jwk ||
    typeof jwk !== 'object' ||
    jwk.kty !== 'RSA' ||
    typeof jwk.n !== 'string' ||
    typeof jwk.e !== 'string' ||
    'd' in jwk ||
    'p' in jwk ||
    'q' in jwk
  ) {
    return res.status(400).json({ error: 'invalid RSA public JWK' });
  }

  const db = await getDb();
  await db.collection('agent_keys').updateOne(
    { workspace, sub: req.user!.sub },
    {
      $set: {
        workspace,
        sub: req.user!.sub,
        publicKeyJwk: { kty: 'RSA', alg: 'RSA-OAEP-256', ext: true, key_ops: ['encrypt'], n: jwk.n, e: jwk.e },
        updatedAt: new Date(),
      },
    },
    { upsert: true }
  );

  res.json({ ok: true });
});

apiRouter.get('/keys/public', requireWorkspaceMember, async (req: AuthenticatedRequest, res) => {
  const workspace = String(req.query.workspace);
  const db = await getDb();
  const keys = await db
    .collection<{ sub: string; publicKeyJwk: Record<string, unknown> }>('agent_keys')
    .find({ workspace })
    .project({ _id: 0, sub: 1, publicKeyJwk: 1 })
    .toArray();
  res.json({ keys });
});

apiRouter.get('/conversations/:contact/notes', requireWorkspaceMember, async (req: AuthenticatedRequest, res) => {
  const workspace = String(req.query.workspace);
  const contact = decodeURIComponent(String(req.params.contact));
  const db = await getDb();

  const notes = await db
    .collection<{
      _id: unknown;
      workspace: string;
      contact: string;
      authorSub: string;
      iv: string;
      ciphertext: string;
      wrappedKeys: Record<string, string>;
      createdAt: Date;
    }>('notes')
    .find({ workspace, contact })
    .sort({ createdAt: 1 })
    .toArray();

  res.json({
    notes: notes.map((n) => ({
      id: String(n._id),
      authorSub: n.authorSub,
      iv: n.iv,
      ciphertext: n.ciphertext,
      wrappedKeys: n.wrappedKeys,
      createdAt: n.createdAt.toISOString(),
    })),
  });
});

apiRouter.post('/conversations/:contact/notes', requireWorkspaceMember, async (req: AuthenticatedRequest, res) => {
  const workspace = String(req.body?.workspace || req.query.workspace || '');
  const contact = decodeURIComponent(String(req.params.contact));
  const iv = typeof req.body?.iv === 'string' ? req.body.iv : '';
  const ciphertext = typeof req.body?.ciphertext === 'string' ? req.body.ciphertext : '';
  const wrappedKeys =
    req.body?.wrappedKeys && typeof req.body.wrappedKeys === 'object' && !Array.isArray(req.body.wrappedKeys)
      ? (req.body.wrappedKeys as Record<string, unknown>)
      : null;

  if (!iv || !ciphertext || !wrappedKeys) {
    return res.status(400).json({ error: 'iv, ciphertext, and wrappedKeys are required' });
  }

  const sanitizedWrapped: Record<string, string> = {};
  for (const [k, v] of Object.entries(wrappedKeys)) {
    if (typeof v === 'string') sanitizedWrapped[k] = v;
  }

  const db = await getDb();
  const createdAt = new Date();
  const insertRes = await db.collection('notes').insertOne({
    workspace,
    contact,
    authorSub: req.user!.sub,
    iv,
    ciphertext,
    wrappedKeys: sanitizedWrapped,
    createdAt,
  });

  await publishWorkspaceEvent(workspace, {
    type: 'note.created',
    contact,
    message_id: String(insertRes.insertedId),
    occurred_at: createdAt.toISOString(),
  });

  res.status(201).json({
    note: {
      id: String(insertRes.insertedId),
      authorSub: req.user!.sub,
      iv,
      ciphertext,
      wrappedKeys: sanitizedWrapped,
      createdAt: createdAt.toISOString(),
    },
  });
});
