import { createServer } from 'node:http';
import { createApp } from './app.js';
import { config } from './config.js';
import { getDb } from './db.js';
import { getRedis } from './redis.js';
import { startOutboxWorker } from './services/outbox.js';
import { attachWebSocketServer } from './services/ws.js';

const app = createApp();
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
