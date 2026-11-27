import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { getRedis } from '../redis.js';
import type { UserSession, WorkspaceMembership } from '../types.js';

export const SESSION_COOKIE_NAME = 'sb_session';
const SESSION_TTL_SECONDS = 86_400;

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export async function createSession(user: UserSession): Promise<string> {
  const sid = crypto.randomBytes(32).toString('hex');
  const redis = getRedis();
  await redis.set(`session:${sid}`, JSON.stringify(user), 'EX', SESSION_TTL_SECONDS);
  return sid;
}

export async function getSession(sid: string | undefined): Promise<UserSession | null> {
  if (!sid || !/^[0-9a-f]{32,128}$/i.test(sid)) return null;
  const redis = getRedis();
  const raw = await redis.get(`session:${sid}`);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as UserSession;
  } catch {
    return null;
  }
}

export async function deleteSession(sid: string | undefined): Promise<void> {
  if (!sid) return;
  const redis = getRedis();
  await redis.del(`session:${sid}`);
}

export async function getSessionFromCookieHeader(cookieHeader: string | undefined): Promise<UserSession | null> {
  const cookies = parseCookies(cookieHeader);
  return getSession(cookies[SESSION_COOKIE_NAME]);
}

export interface AuthenticatedRequest extends Request {
  user?: UserSession;
  workspaceMembership?: WorkspaceMembership;
}

export async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  const user = await getSessionFromCookieHeader(req.headers.cookie);
  if (!user) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  req.user = user;
  next();
}

export function getRequestedWorkspace(req: Request): string {
  if (typeof req.query.workspace === 'string' && req.query.workspace) return req.query.workspace;
  if (req.body && typeof req.body === 'object' && typeof (req.body as { workspace?: unknown }).workspace === 'string') {
    return (req.body as { workspace: string }).workspace;
  }
  if (typeof req.params.workspace === 'string' && req.params.workspace) return req.params.workspace;
  return '';
}

export function requireWorkspaceMember(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const user = req.user;
  if (!user) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  const workspace = getRequestedWorkspace(req);
  if (!workspace) {
    res.status(400).json({ error: 'workspace is required' });
    return;
  }
  const membership = user.workspaces.find((w) => w.id === workspace);
  if (!membership) {
    res.status(403).json({ error: 'forbidden' });
    return;
  }
  req.workspaceMembership = membership;
  next();
}
