export interface WorkspaceMembership {
  id: string;
  role: 'admin' | 'agent';
}

export interface MeResponse {
  sub: string;
  name?: string;
  email?: string;
  workspaces: WorkspaceMembership[];
}

export interface ConversationSummary {
  workspace: string;
  contact: string;
  assignee: string | null;
  status: 'open' | 'closed';
  lastMessageAt: string;
  lastPreview: { text: string; direction: 'inbound' | 'outbound'; at: string } | null;
}

export interface ThreadMessage {
  id: string;
  client_ref?: string;
  direction: 'inbound' | 'outbound';
  text: string;
  status?: 'queued' | 'sent' | 'delivered' | 'failed';
  at: string;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    ...init,
    headers: {
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    const err = new Error(body.error || `Request failed (${res.status})`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}

export const api = {
  me: () => requestJson<MeResponse>('/api/me'),
  logout: () => requestJson<{ ok: boolean }>('/auth/logout', { method: 'POST' }),
  conversations: (workspace: string, status: string, cursor?: string | null) => {
    const qs = new URLSearchParams({ workspace, status, limit: '50' });
    if (cursor) qs.set('cursor', cursor);
    return requestJson<{ conversations: ConversationSummary[]; nextCursor: string | null }>(
      `/api/conversations?${qs.toString()}`
    );
  },
  messages: (workspace: string, contact: string) =>
    requestJson<{
      conversation: ConversationSummary | null;
      messages: ThreadMessage[];
    }>(`/api/conversations/${encodeURIComponent(contact)}/messages?workspace=${encodeURIComponent(workspace)}`),
  claim: (workspace: string, contact: string) =>
    requestJson<{ conversation: ConversationSummary }>(
      `/api/conversations/${encodeURIComponent(contact)}/claim`,
      { method: 'POST', body: JSON.stringify({ workspace }) }
    ),
  setStatus: (workspace: string, contact: string, status: 'open' | 'closed') =>
    requestJson<{ conversation: ConversationSummary }>(
      `/api/conversations/${encodeURIComponent(contact)}/status`,
      { method: 'POST', body: JSON.stringify({ workspace, status }) }
    ),
  reply: (workspace: string, contact: string, text: string, clientRef: string) =>
    requestJson<{ ok: boolean; client_ref: string; status: 'queued' }>(
      `/api/conversations/${encodeURIComponent(contact)}/reply`,
      { method: 'POST', body: JSON.stringify({ workspace, text, client_ref: clientRef }) }
    ),
};
