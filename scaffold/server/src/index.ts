import express from 'express';
import { createServer } from 'node:http';
import { config } from './config.js';
import { getDb } from './db.js';
import { getRedis } from './redis.js';
import { apiRouter } from './routes/api.js';
import { authRouter } from './routes/auth.js';
import { graderRouter } from './routes/grader.js';
import { webhooksRouter } from './routes/webhooks.js';
import { startOutboxWorker } from './services/outbox.js';
import { attachWebSocketServer } from './services/ws.js';

const app = express();

app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

// Mount webhook route BEFORE global express.json() so it receives the exact raw body for HMAC verification.
app.use('/webhooks', webhooksRouter);

app.use(express.json({ limit: '1mb' }));
app.use('/auth', authRouter);
app.use('/api', apiRouter);
app.use('/__grader', graderRouter);

const server = createServer(app);
attachWebSocketServer(server);

async function main(): Promise<void> {
  await getDb();
  getRedis();
  startOutboxWorker();

  server.listen(config.port, () => {
    console.log(`server on http://localhost:${config.port}`);
  });
}

main().catch((err) => {
  console.error('fatal startup error:', err);
  process.exit(1);
});
