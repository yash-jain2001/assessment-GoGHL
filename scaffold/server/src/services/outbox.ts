import crypto from 'node:crypto';
import { getDb } from '../db.js';
import { getRedis } from '../redis.js';
import type { OutboundMessageDoc } from '../types.js';
import { sendViaPigeon } from './pigeon.js';

const INSTANCE_ID = `srv_${crypto.randomBytes(6).toString('hex')}`;
const LEASE_MS = 18_000;
const POLL_MS = 200;

// Distributed token bucket in Redis: capacity 7, refill 3.8 tokens/sec.
// Returns wait time in ms (0 if a token was acquired).
const TOKEN_BUCKET_LUA = `
local cooloffKey = KEYS[1]
local outageKey = KEYS[2]
local bucketKey = KEYS[3]
local now = tonumber(ARGV[1])
local capacity = tonumber(ARGV[2])
local refillPerSec = tonumber(ARGV[3])

local cooloffPttl = redis.call('PTTL', cooloffKey)
if cooloffPttl and cooloffPttl > 0 then
  return cooloffPttl
end

local outagePttl = redis.call('PTTL', outageKey)
if outagePttl and outagePttl > 0 then
  return outagePttl
end

local data = redis.call('HMGET', bucketKey, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if not tokens or not ts then
  tokens = capacity
  ts = now
else
  local elapsed = math.max(0, now - ts) / 1000.0
  tokens = math.min(capacity, tokens + elapsed * refillPerSec)
  ts = now
end

if tokens < 1.0 then
  local needMs = math.ceil(((1.0 - tokens) / refillPerSec) * 1000.0)
  redis.call('HMSET', bucketKey, 'tokens', tokens, 'ts', ts)
  redis.call('PEXPIRE', bucketKey, 60000)
  return math.max(50, needMs)
end

tokens = tokens - 1.0
redis.call('HMSET', bucketKey, 'tokens', tokens, 'ts', ts)
redis.call('PEXPIRE', bucketKey, 60000)
return 0
`;

let timer: NodeJS.Timeout | undefined;
let running = false;
let activeJobs = 0;
const MAX_CONCURRENCY = 4;

async function acquireSendSlot(workspace: string): Promise<number> {
  const redis = getRedis();
  const waitMs = (await redis.eval(
    TOKEN_BUCKET_LUA,
    3,
    `pigeon:cooloff:${workspace}`,
    `pigeon:outage:${workspace}`,
    `pigeon:bucket:${workspace}`,
    Date.now(),
    7,
    3.8
  )) as number;
  return Number(waitMs) || 0;
}

async function setCooloff(workspace: string, ms: number): Promise<void> {
  const redis = getRedis();
  const safeMs = Math.max(200, ms);
  await redis.set(`pigeon:cooloff:${workspace}`, '1', 'PX', safeMs);
  await redis.hmset(`pigeon:bucket:${workspace}`, 'tokens', '0', 'ts', String(Date.now()));
}

async function setOutageBackoff(workspace: string, ms: number): Promise<void> {
  const redis = getRedis();
  await redis.set(`pigeon:outage:${workspace}`, '1', 'PX', Math.max(500, ms), 'NX');
}

async function processOneJob(job: OutboundMessageDoc): Promise<void> {
  const db = await getDb();
  const col = db.collection<OutboundMessageDoc>('outbound_messages');

  const waitMs = await acquireSendSlot(job.workspace);
  if (waitMs > 0) {
    await col.updateOne(
      { workspace: job.workspace, clientRef: job.clientRef, leaseOwner: INSTANCE_ID, sendState: 'pending' },
      {
        $set: {
          leaseOwner: null,
          leaseExpiresAt: null,
          nextAttemptAt: new Date(Date.now() + waitMs),
          updatedAt: new Date(),
        },
      }
    );
    return;
  }

  const res = await sendViaPigeon({
    workspace: job.workspace,
    to: job.contact,
    text: job.text,
    clientRef: job.clientRef,
  });

  const now = new Date();

  if (res.kind === 'accepted') {
    await col.updateOne(
      { workspace: job.workspace, clientRef: job.clientRef },
      {
        $set: {
          sendState: 'accepted',
          pigeonMessageId: res.pigeonMessageId ?? null,
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: now,
        },
      }
    );
    return;
  }

  if (res.kind === 'bad_request') {
    await col.updateOne(
      { workspace: job.workspace, clientRef: job.clientRef },
      {
        $set: {
          sendState: 'failed_perm',
          status: 'failed',
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: now,
        },
      }
    );
    return;
  }

  if (res.kind === 'rate_limited') {
    const retryMs = (res.retryAfterSeconds ?? 2) * 1000 + 250;
    await setCooloff(job.workspace, retryMs);
    await col.updateOne(
      { workspace: job.workspace, clientRef: job.clientRef, sendState: 'pending' },
      {
        $set: {
          leaseOwner: null,
          leaseExpiresAt: null,
          nextAttemptAt: new Date(Date.now() + retryMs),
          updatedAt: now,
        },
        $inc: { attempts: 1 },
      }
    );
    return;
  }

  // 'unavailable' (503 / outage / timeout)
  const nextAttempts = (job.attempts || 0) + 1;
  const backoffMs = Math.min(4000, 750 * Math.pow(1.6, Math.min(nextAttempts, 5)));
  await setOutageBackoff(job.workspace, 1500);
  await col.updateOne(
    { workspace: job.workspace, clientRef: job.clientRef, sendState: 'pending' },
    {
      $set: {
        leaseOwner: null,
        leaseExpiresAt: null,
        nextAttemptAt: new Date(Date.now() + backoffMs),
        updatedAt: now,
      },
      $inc: { attempts: 1 },
    }
  );
}

async function pumpOutbox(): Promise<void> {
  if (!running) return;
  try {
    const db = await getDb();
    const col = db.collection<OutboundMessageDoc>('outbound_messages');

    while (running && activeJobs < MAX_CONCURRENCY) {
      const now = new Date();
      const job = await col.findOneAndUpdate(
        {
          sendState: 'pending',
          nextAttemptAt: { $lte: now },
          $or: [{ leaseExpiresAt: null }, { leaseExpiresAt: { $lte: now } }],
        },
        {
          $set: {
            leaseOwner: INSTANCE_ID,
            leaseExpiresAt: new Date(Date.now() + LEASE_MS),
          },
        },
        {
          sort: { nextAttemptAt: 1, createdAt: 1 },
          returnDocument: 'after',
        }
      );

      if (!job) break;

      activeJobs++;
      void processOneJob(job)
        .catch((err) => {
          console.error('outbox job error:', err);
        })
        .finally(() => {
          activeJobs--;
          if (running) kickOutbox();
        });
    }
  } catch (err) {
    console.error('outbox pump error:', err);
  }
}

export function kickOutbox(): void {
  if (!running) return;
  setImmediate(() => {
    void pumpOutbox();
  });
}

export function startOutboxWorker(): void {
  if (running) return;
  running = true;
  timer = setInterval(() => {
    void pumpOutbox();
  }, POLL_MS);
  timer.unref();
  kickOutbox();
}

export function stopOutboxWorker(): void {
  running = false;
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }
}
