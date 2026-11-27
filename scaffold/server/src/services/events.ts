import { getDb } from '../db.js';
import { getRedis } from '../redis.js';
import type { WsEventDoc } from '../types.js';

const CHANNEL_PREFIX = 'ws:events:';

export function channelForWorkspace(workspace: string): string {
  return `${CHANNEL_PREFIX}${workspace}`;
}

export async function publishWorkspaceEvent(
  workspace: string,
  payload: Omit<WsEventDoc, 'workspace' | 'seq' | 'createdAt'>
): Promise<WsEventDoc> {
  const db = await getDb();
  const redis = getRedis();

  const seq = await redis.incr(`ws:seq:${workspace}`);
  const doc: WsEventDoc = {
    workspace,
    seq,
    ...payload,
    createdAt: new Date(),
  };

  await db.collection<WsEventDoc>('ws_events').insertOne(doc);
  await redis.publish(channelForWorkspace(workspace), JSON.stringify(doc));
  return doc;
}

export async function getEventsAfter(workspace: string, afterSeq: number): Promise<WsEventDoc[]> {
  const db = await getDb();
  return db
    .collection<WsEventDoc>('ws_events')
    .find({ workspace, seq: { $gt: afterSeq } })
    .sort({ seq: 1 })
    .toArray();
}
