import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { getRedis } from '../redis.js';
import type { WsEventDoc } from '../types.js';
import { channelForWorkspace, getEventsAfter } from './events.js';
import { getSessionFromCookieHeader } from './sessions.js';

interface ClientSlot {
  ws: WebSocket;
  workspace: string;
  lastSentSeq: number;
  ready: boolean;
  buffer: WsEventDoc[];
  queue: Promise<void>;
}

function serializeEvent(ev: WsEventDoc): string {
  const frame: Record<string, unknown> = {
    seq: ev.seq,
    type: ev.type,
  };
  if (ev.contact !== undefined) frame.contact = ev.contact;
  if (ev.message_id !== undefined) frame.message_id = ev.message_id;
  if (ev.client_ref !== undefined) frame.client_ref = ev.client_ref;
  if (ev.status !== undefined) frame.status = ev.status;
  if (ev.assignee !== undefined) frame.assignee = ev.assignee;
  if (ev.text !== undefined) frame.text = ev.text;
  if (ev.occurred_at !== undefined) frame.occurred_at = ev.occurred_at;
  return JSON.stringify(frame);
}

export function attachWebSocketServer(server: HttpServer): void {
  const wss = new WebSocketServer({ noServer: true });
  const sub = getRedis().duplicate();
  const clientsByWorkspace = new Map<string, Set<ClientSlot>>();

  const sendOrdered = async (slot: ClientSlot, ev: WsEventDoc) => {
    if (slot.ws.readyState !== WebSocket.OPEN) return;
    if (ev.seq <= slot.lastSentSeq) return;

    // If a concurrent instance published a higher seq first, briefly check Mongo for any missing intermediate events.
    if (slot.lastSentSeq >= 0 && ev.seq > slot.lastSentSeq + 1) {
      await new Promise((r) => setTimeout(r, 45));
      if (slot.ws.readyState !== WebSocket.OPEN) return;
      const missing = await getEventsAfter(slot.workspace, slot.lastSentSeq);
      for (const m of missing) {
        if (m.seq > slot.lastSentSeq && slot.ws.readyState === WebSocket.OPEN) {
          slot.ws.send(serializeEvent(m));
          slot.lastSentSeq = m.seq;
        }
      }
      return;
    }

    slot.ws.send(serializeEvent(ev));
    slot.lastSentSeq = ev.seq;
  };

  sub.on('message', (channel, message) => {
    let ev: WsEventDoc;
    try {
      ev = JSON.parse(message) as WsEventDoc;
    } catch {
      return;
    }
    const workspace = ev.workspace || channel.replace('ws:events:', '');
    const set = clientsByWorkspace.get(workspace);
    if (!set) return;

    for (const slot of set) {
      if (!slot.ready) {
        slot.buffer.push(ev);
      } else {
        slot.queue = slot.queue.then(() => sendOrdered(slot, ev)).catch(() => {});
      }
    }
  });

  const rejectUpgrade = (socket: Duplex, statusCode: number, text: string) => {
    socket.write(`HTTP/1.1 ${statusCode} ${text}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };

  server.on('upgrade', async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      if (url.pathname !== '/ws') {
        rejectUpgrade(socket, 404, 'Not Found');
        return;
      }

      const workspace = url.searchParams.get('workspace') || '';
      const user = await getSessionFromCookieHeader(req.headers.cookie);
      if (!user) {
        rejectUpgrade(socket, 401, 'Unauthorized');
        return;
      }

      if (!workspace || !user.workspaces.some((w) => w.id === workspace)) {
        rejectUpgrade(socket, 403, 'Forbidden');
        return;
      }

      const afterParam = url.searchParams.get('after');
      const hasAfter = afterParam !== null && afterParam !== '' && Number.isFinite(Number(afterParam));
      const afterSeq = hasAfter ? Number(afterParam) : null;

      wss.handleUpgrade(req, socket, head, async (ws) => {
        const redis = getRedis();
        let set = clientsByWorkspace.get(workspace);
        const needSubscribe = !set || set.size === 0;
        if (!set) {
          set = new Set<ClientSlot>();
          clientsByWorkspace.set(workspace, set);
        }

        const baselineSeq =
          afterSeq !== null ? afterSeq : Number((await redis.get(`ws:seq:${workspace}`)) || '0');

        const slot: ClientSlot = {
          ws,
          workspace,
          lastSentSeq: baselineSeq,
          ready: false,
          buffer: [],
          queue: Promise.resolve(),
        };
        set.add(slot);

        ws.on('close', () => {
          const s = clientsByWorkspace.get(workspace);
          if (s) {
            s.delete(slot);
            if (s.size === 0) {
              clientsByWorkspace.delete(workspace);
              void sub.unsubscribe(channelForWorkspace(workspace)).catch(() => {});
            }
          }
        });

        try {
          if (needSubscribe) {
            await sub.subscribe(channelForWorkspace(workspace));
          }

          if (afterSeq !== null) {
            const missed = await getEventsAfter(workspace, afterSeq);
            for (const ev of missed) {
              if (ev.seq > slot.lastSentSeq && ws.readyState === WebSocket.OPEN) {
                ws.send(serializeEvent(ev));
                slot.lastSentSeq = ev.seq;
              }
            }
          }

          slot.ready = true;
          const buffered = slot.buffer.splice(0).sort((a, b) => a.seq - b.seq);
          for (const ev of buffered) {
            await sendOrdered(slot, ev);
          }
        } catch (err) {
          console.error('ws init error:', err);
          ws.close();
        }
      });
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
    }
  });
}
