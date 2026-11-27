import { config } from '../config.js';
import { getDb } from '../db.js';
import type { ConversationDoc, InboundMessageDoc, OutboundMessageDoc, OutboundStatus } from '../types.js';
import { publishWorkspaceEvent } from './events.js';
import { kickOutbox } from './outbox.js';

const STATUS_PREV_ALLOWED: Record<OutboundStatus, OutboundStatus[]> = {
  queued: [],
  sent: ['queued'],
  delivered: ['queued', 'sent'],
  failed: ['queued', 'sent'],
};

function isDuplicateKeyError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

export async function ensureConversation(workspace: string, contact: string, activityAt: Date): Promise<void> {
  const db = await getDb();
  const now = new Date();
  try {
    await db.collection<ConversationDoc>('conversations').updateOne(
      { workspace, contact },
      {
        $set: { updatedAt: now },
        $max: { lastMessageAt: activityAt },
        $setOnInsert: {
          workspace,
          contact,
          assignee: null,
          status: 'open',
          createdAt: now,
        },
      },
      { upsert: true }
    );
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    await db.collection<ConversationDoc>('conversations').updateOne(
      { workspace, contact },
      { $set: { updatedAt: now }, $max: { lastMessageAt: activityAt } }
    );
  }
}

export async function recordInboundMessage(params: {
  workspace: string;
  contact: string;
  messageId: string;
  eventId: string;
  text: string;
  occurredAt: Date;
}): Promise<{ inserted: boolean }> {
  const db = await getDb();
  const now = new Date();

  await ensureConversation(params.workspace, params.contact, params.occurredAt);

  let inserted = false;
  try {
    const res = await db.collection<InboundMessageDoc>('inbound_messages').updateOne(
      { workspace: params.workspace, messageId: params.messageId },
      {
        $setOnInsert: {
          workspace: params.workspace,
          contact: params.contact,
          messageId: params.messageId,
          eventId: params.eventId,
          text: params.text,
          occurredAt: params.occurredAt,
          createdAt: now,
        },
      },
      { upsert: true }
    );
    inserted = res.upsertedCount === 1;
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    inserted = false;
  }

  if (inserted) {
    await publishWorkspaceEvent(params.workspace, {
      type: 'message.inbound',
      contact: params.contact,
      message_id: params.messageId,
      text: params.text,
      occurred_at: params.occurredAt.toISOString(),
    });
  }

  return { inserted };
}

export async function updateOutboundStatus(params: {
  workspace: string;
  clientRef: string;
  messageId?: string;
  status: OutboundStatus;
}): Promise<void> {
  const allowedPrev = STATUS_PREV_ALLOWED[params.status];
  if (!allowedPrev || allowedPrev.length === 0) return;

  const db = await getDb();
  const now = new Date();

  const updated = await db.collection<OutboundMessageDoc>('outbound_messages').findOneAndUpdate(
    {
      workspace: params.workspace,
      clientRef: params.clientRef,
      status: { $in: allowedPrev },
    },
    {
      $set: {
        status: params.status,
        sendState: 'accepted',
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: now,
        ...(params.messageId ? { pigeonMessageId: params.messageId } : {}),
      },
    },
    { returnDocument: 'after' }
  );

  if (updated) {
    await publishWorkspaceEvent(params.workspace, {
      type: 'message.status',
      contact: updated.contact,
      client_ref: params.clientRef,
      status: params.status,
    });
  }
}

export async function claimConversation(params: {
  workspace: string;
  contact: string;
  agent: string;
}): Promise<{ ok: true; conversation: ConversationDoc } | { ok: false; reason: 'conflict' | 'invalid_workspace' }> {
  if (!config.pigeon.apiKeys[params.workspace]) {
    return { ok: false, reason: 'invalid_workspace' };
  }

  const db = await getDb();
  const col = db.collection<ConversationDoc>('conversations');
  const now = new Date();

  const before = await col.findOne({ workspace: params.workspace, contact: params.contact });

  let doc: ConversationDoc | null = null;
  try {
    doc = await col.findOneAndUpdate(
      {
        workspace: params.workspace,
        contact: params.contact,
        $or: [{ assignee: null }, { assignee: params.agent }],
      },
      {
        $set: { assignee: params.agent, updatedAt: now },
        $setOnInsert: {
          workspace: params.workspace,
          contact: params.contact,
          status: 'open',
          lastMessageAt: now,
          createdAt: now,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
    doc = await col.findOneAndUpdate(
      {
        workspace: params.workspace,
        contact: params.contact,
        $or: [{ assignee: null }, { assignee: params.agent }],
      },
      { $set: { assignee: params.agent, updatedAt: now } },
      { returnDocument: 'after' }
    );
  }

  if (!doc) {
    return { ok: false, reason: 'conflict' };
  }

  if (!before || before.assignee !== params.agent) {
    await publishWorkspaceEvent(params.workspace, {
      type: 'conversation.assigned',
      contact: params.contact,
      assignee: params.agent,
    });
  }

  return { ok: true, conversation: doc };
}

export async function setConversationStatus(params: {
  workspace: string;
  contact: string;
  status: 'open' | 'closed';
}): Promise<ConversationDoc | null> {
  const db = await getDb();
  const update: Record<string, unknown> = { status: params.status, updatedAt: new Date() };
  if (params.status === 'closed') {
    update.assignee = null;
  }
  return db
    .collection<ConversationDoc>('conversations')
    .findOneAndUpdate({ workspace: params.workspace, contact: params.contact }, { $set: update }, { returnDocument: 'after' });
}

export async function queueOutboundReply(params: {
  workspace: string;
  contact: string;
  text: string;
  clientRef: string;
}): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  if (!config.pigeon.apiKeys[params.workspace]) {
    return { ok: false, status: 400, error: 'unknown workspace' };
  }
  if (!params.contact || !params.text || !params.clientRef) {
    return { ok: false, status: 400, error: 'contact, text, and client_ref are required' };
  }

  const db = await getDb();
  const now = new Date();

  await ensureConversation(params.workspace, params.contact, now);

  try {
    await db.collection<OutboundMessageDoc>('outbound_messages').updateOne(
      { workspace: params.workspace, clientRef: params.clientRef },
      {
        $setOnInsert: {
          workspace: params.workspace,
          contact: params.contact,
          clientRef: params.clientRef,
          text: params.text,
          status: 'queued',
          sendState: 'pending',
          pigeonMessageId: null,
          attempts: 0,
          nextAttemptAt: now,
          leaseOwner: null,
          leaseExpiresAt: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true }
    );
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err;
  }

  kickOutbox();
  return { ok: true };
}
