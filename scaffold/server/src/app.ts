import express, { type NextFunction, type Request, type Response } from 'express';
import { apiRouter } from './routes/api.js';
import { authRouter } from './routes/auth.js';
import { graderRouter } from './routes/grader.js';
import { webhooksRouter } from './routes/webhooks.js';

export function createApp() {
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

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status =
      typeof err === 'object' && err !== null && 'status' in err && typeof (err as { status: unknown }).status === 'number'
        ? (err as { status: number }).status
        : 500;
    res.status(status >= 400 && status < 500 ? status : 500).json({ error: 'request error' });
  });

  return app;
}
