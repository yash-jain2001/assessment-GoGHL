import { MongoClient, type Db } from 'mongodb';
import { config } from './config.js';

let client: MongoClient | undefined;
let indexesReady: Promise<void> | undefined;

export async function getDb(): Promise<Db> {
  if (!client) {
    client = new MongoClient(config.mongoUrl);
    await client.connect();
  }
  const db = client.db();
  if (!indexesReady) {
    indexesReady = ensureIndexes(db).catch((err) => {
      indexesReady = undefined;
      throw err;
    });
  }
  await indexesReady;
  return db;
}

export async function ensureIndexes(db: Db): Promise<void> {
  await Promise.all([
    db.collection('conversations').createIndex({ workspace: 1, contact: 1 }, { unique: true }),
    db.collection('conversations').createIndex({ workspace: 1, lastMessageAt: -1 }),
    db.collection('inbound_messages').createIndex({ workspace: 1, messageId: 1 }, { unique: true }),
    db.collection('inbound_messages').createIndex({ workspace: 1, contact: 1, occurredAt: 1, messageId: 1 }),
    db.collection('outbound_messages').createIndex({ workspace: 1, clientRef: 1 }, { unique: true }),
    db.collection('outbound_messages').createIndex({ sendState: 1, nextAttemptAt: 1, leaseExpiresAt: 1 }),
    db.collection('ws_events').createIndex({ workspace: 1, seq: 1 }, { unique: true }),
    db.collection('notes').createIndex({ workspace: 1, contact: 1, createdAt: 1 }),
    db.collection('agent_keys').createIndex({ workspace: 1, sub: 1 }, { unique: true }),
  ]);
}

export function resetIndexCache(): void {
  indexesReady = undefined;
}

export async function closeDb(): Promise<void> {
  if (client) {
    await client.close();
    client = undefined;
    indexesReady = undefined;
  }
}
