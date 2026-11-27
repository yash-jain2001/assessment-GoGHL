import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type ConversationSummary, type MeResponse, type ThreadMessage } from './api';
import {
  decryptNote,
  encryptNoteForMembers,
  getOrCreateAgentKeys,
  type AgentKeyBundle,
} from './crypto';

interface DecryptedNote {
  id: string;
  authorSub: string;
  text: string;
  createdAt: string;
}

interface WsFrame {
  seq: number;
  type: string;
  contact?: string;
  message_id?: string;
  client_ref?: string;
  status?: 'queued' | 'sent' | 'delivered' | 'failed' | 'open' | 'closed';
  assignee?: string | null;
  text?: string;
  occurred_at?: string;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function App() {
  const [me, setMe] = useState<MeResponse | null | undefined>(undefined);
  const [workspace, setWorkspace] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'open' | 'closed'>('all');
  const [conversations, setConversations] = useState<ConversationSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingList, setLoadingList] = useState(false);

  const [selectedContact, setSelectedContact] = useState<string | null>(null);
  const [activeConv, setActiveConv] = useState<ConversationSummary | null>(null);
  const [messages, setMessages] = useState<ThreadMessage[]>([]);
  const [loadingThread, setLoadingThread] = useState(false);

  const [replyText, setReplyText] = useState('');
  const [sending, setSending] = useState(false);
  const [claiming, setClaiming] = useState(false);
  const [wsState, setWsState] = useState<'connecting' | 'live' | 'reconnecting'>('connecting');
  const [error, setError] = useState<string | null>(null);

  const [agentKeys, setAgentKeys] = useState<AgentKeyBundle | null>(null);
  const [notes, setNotes] = useState<DecryptedNote[]>([]);
  const [noteText, setNoteText] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const lastSeqRef = useRef<number | null>(null);
  const selectedContactRef = useRef<string | null>(null);
  selectedContactRef.current = selectedContact;
  const agentKeysRef = useRef<AgentKeyBundle | null>(null);
  agentKeysRef.current = agentKeys;
  const meRef = useRef<MeResponse | null | undefined>(undefined);
  meRef.current = me;

  useEffect(() => {
    api
      .me()
      .then((user) => {
        setMe(user);
        if (user.workspaces.length > 0) {
          setWorkspace((prev) =>
            prev && user.workspaces.some((w) => w.id === prev) ? prev : user.workspaces[0].id
          );
        }
      })
      .catch(() => setMe(null));
  }, []);

  const loadConversations = useCallback(
    async (ws: string, filter: string, cursor?: string | null) => {
      if (!ws) return;
      setLoadingList(true);
      try {
        const data = await api.conversations(ws, filter, cursor);
        setConversations((prev) => (cursor ? [...prev, ...data.conversations] : data.conversations));
        setNextCursor(data.nextCursor);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load conversations');
      } finally {
        setLoadingList(false);
      }
    },
    []
  );

  useEffect(() => {
    if (!workspace) return;
    setSelectedContact(null);
    setActiveConv(null);
    setMessages([]);
    lastSeqRef.current = null;
    void loadConversations(workspace, statusFilter);
  }, [workspace, statusFilter, loadConversations]);

  const loadThread = useCallback(async (ws: string, contact: string) => {
    setLoadingThread(true);
    try {
      const data = await api.messages(ws, contact);
      setActiveConv(data.conversation);
      setMessages(data.messages);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load messages');
    } finally {
      setLoadingThread(false);
    }
  }, []);

  useEffect(() => {
    if (!me || !workspace) return;
    getOrCreateAgentKeys(me.sub)
      .then(async (bundle) => {
        setAgentKeys(bundle);
        await api.uploadPublicKey(workspace, bundle.publicKeyJwk);
      })
      .catch(() => {});
  }, [me, workspace]);

  const loadNotes = useCallback(async (ws: string, contact: string, sub: string, bundle: AgentKeyBundle | null) => {
    if (!bundle) return;
    try {
      const res = await api.getNotes(ws, contact);
      const decrypted = await Promise.all(
        res.notes.map(async (n) => {
          const text = await decryptNote(n, sub, bundle.privateKey);
          return {
            id: n.id,
            authorSub: n.authorSub,
            text: text ?? '[Encrypted note — unreadable with this browser key]',
            createdAt: n.createdAt,
          };
        })
      );
      setNotes(decrypted);
    } catch {
      // keep existing notes on transient error
    }
  }, []);

  useEffect(() => {
    if (!workspace || !selectedContact) {
      setNotes([]);
      return;
    }
    void loadThread(workspace, selectedContact);
  }, [workspace, selectedContact, loadThread]);

  useEffect(() => {
    if (!workspace || !selectedContact || !me || !agentKeys) return;
    void loadNotes(workspace, selectedContact, me.sub, agentKeys);
  }, [workspace, selectedContact, me, agentKeys, loadNotes]);

  // Real-time WebSocket connection with automatic reconnect & ?after=seq replay
  useEffect(() => {
    if (!me || !workspace) return;
    let closed = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | undefined;
    let attempt = 0;

    const connect = () => {
      if (closed) return;
      setWsState(attempt === 0 ? 'connecting' : 'reconnecting');
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const after = lastSeqRef.current !== null ? `&after=${lastSeqRef.current}` : '';
      ws = new WebSocket(`${proto}//${location.host}/ws?workspace=${encodeURIComponent(workspace)}${after}`);

      ws.onopen = () => {
        attempt = 0;
        setWsState('live');
      };

      ws.onmessage = (event) => {
        let frame: WsFrame;
        try {
          frame = JSON.parse(String(event.data)) as WsFrame;
        } catch {
          return;
        }
        if (typeof frame.seq === 'number') {
          lastSeqRef.current = frame.seq;
        }

        if (frame.type === 'message.inbound' && frame.contact && frame.message_id) {
          const at = frame.occurred_at || new Date().toISOString();
          const text = frame.text || '';
          const contact = frame.contact;

          setConversations((prev) => {
            const existing = prev.find((c) => c.contact === contact);
            const updated: ConversationSummary = existing
              ? {
                  ...existing,
                  lastMessageAt: at,
                  lastPreview: { text, direction: 'inbound', at },
                }
              : {
                  workspace,
                  contact,
                  assignee: null,
                  status: 'open',
                  lastMessageAt: at,
                  lastPreview: { text, direction: 'inbound', at },
                };
            return [updated, ...prev.filter((c) => c.contact !== contact)];
          });

          if (selectedContactRef.current === contact) {
            setMessages((prev) => {
              if (prev.some((m) => m.id === frame.message_id)) return prev;
              return [
                ...prev,
                {
                  id: frame.message_id!,
                  direction: 'inbound',
                  text,
                  at,
                },
              ];
            });
          }
        } else if (frame.type === 'message.status' && frame.client_ref && frame.status) {
          const nextStatus = frame.status as ThreadMessage['status'];
          if (selectedContactRef.current === frame.contact) {
            setMessages((prev) =>
              prev.map((m) =>
                m.client_ref === frame.client_ref || m.id === frame.client_ref
                  ? { ...m, status: nextStatus }
                  : m
              )
            );
          }
        } else if (frame.type === 'conversation.assigned' && frame.contact) {
          const nextAssignee = frame.assignee ?? null;
          const nextStatus =
            frame.status === 'open' || frame.status === 'closed' ? frame.status : undefined;

          setConversations((prev) =>
            prev.map((c) =>
              c.contact === frame.contact
                ? { ...c, assignee: nextAssignee, ...(nextStatus ? { status: nextStatus } : {}) }
                : c
            )
          );
          if (selectedContactRef.current === frame.contact) {
            setActiveConv((prev) =>
              prev
                ? { ...prev, assignee: nextAssignee, ...(nextStatus ? { status: nextStatus } : {}) }
                : prev
            );
          }
        } else if (frame.type === 'note.created' && frame.contact) {
          if (selectedContactRef.current === frame.contact && meRef.current && agentKeysRef.current) {
            void loadNotes(workspace, frame.contact, meRef.current.sub, agentKeysRef.current);
          }
        }
      };

      ws.onclose = () => {
        if (closed) return;
        setWsState('reconnecting');
        const delay = Math.min(5000, 500 * Math.pow(2, attempt++));
        retryTimer = window.setTimeout(connect, delay);
      };
    };

    connect();
    return () => {
      closed = true;
      if (retryTimer) window.clearTimeout(retryTimer);
      ws?.close();
    };
  }, [me, workspace]);

  const handleClaim = async () => {
    if (!workspace || !selectedContact) return;
    setClaiming(true);
    try {
      const res = await api.claim(workspace, selectedContact);
      setActiveConv((prev) => ({ ...(prev || res.conversation), assignee: res.conversation.assignee }));
      setConversations((prev) =>
        prev.map((c) => (c.contact === selectedContact ? { ...c, assignee: res.conversation.assignee } : c))
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not claim conversation');
    } finally {
      setClaiming(false);
    }
  };

  const handleToggleStatus = async () => {
    if (!workspace || !selectedContact || !activeConv) return;
    const next = activeConv.status === 'closed' ? 'open' : 'closed';
    try {
      const res = await api.setStatus(workspace, selectedContact, next);
      setActiveConv((prev) =>
        prev ? { ...prev, status: res.conversation.status, assignee: res.conversation.assignee } : prev
      );
      setConversations((prev) =>
        prev.map((c) =>
          c.contact === selectedContact
            ? { ...c, status: res.conversation.status, assignee: res.conversation.assignee }
            : c
        )
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update status');
    }
  };

  const handleSendReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspace || !selectedContact) return;
    const text = replyText.trim();
    if (!text) return;

    const clientRef = `ui_${crypto.randomUUID()}`;
    setSending(true);
    setReplyText('');

    const optimistic: ThreadMessage = {
      id: clientRef,
      client_ref: clientRef,
      direction: 'outbound',
      text,
      status: 'queued',
      at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimistic]);

    try {
      await api.reply(workspace, selectedContact, text, clientRef);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to send reply');
      setMessages((prev) => prev.filter((m) => m.id !== clientRef));
      setReplyText(text);
    } finally {
      setSending(false);
    }
  };

  const handleAddNote = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!workspace || !selectedContact || !me || !agentKeys) return;
    const text = noteText.trim();
    if (!text) return;

    setSavingNote(true);
    try {
      const { keys } = await api.getWorkspacePublicKeys(workspace);
      const recipients = keys.some((k) => k.sub === me.sub)
        ? keys
        : [...keys, { sub: me.sub, publicKeyJwk: agentKeys.publicKeyJwk }];
      const payload = await encryptNoteForMembers(text, recipients);
      await api.createNote(workspace, selectedContact, payload);
      setNoteText('');
      await loadNotes(workspace, selectedContact, me.sub, agentKeys);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save encrypted note');
    } finally {
      setSavingNote(false);
    }
  };

  const handleLogout = async () => {
    await api.logout().catch(() => {});
    setMe(null);
  };

  if (me === undefined) {
    return (
      <div className="login-shell">
        <div className="login-card">Loading Switchboard…</div>
      </div>
    );
  }

  if (me === null) {
    return (
      <div className="login-shell">
        <div className="login-card">
          <h1>Switchboard</h1>
          <p>Shared team inbox for customer support agents. Sign in with your workspace account to continue.</p>
          <a className="btn btn-primary" href="/auth/login?returnTo=/">
            Sign in with Mock IdP
          </a>
        </div>
      </div>
    );
  }

  const currentRole = me.workspaces.find((w) => w.id === workspace)?.role;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-left">
          <span className="brand">Switchboard</span>
          <select
            className="ws-select"
            value={workspace}
            onChange={(e) => setWorkspace(e.target.value)}
            aria-label="Workspace"
          >
            {me.workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.id} ({w.role})
              </option>
            ))}
          </select>
          <span className={`pill ${wsState === 'live' ? 'pill-live' : 'pill-reconnecting'}`}>
            {wsState === 'live' ? 'Live' : wsState === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
          </span>
        </div>

        <div className="topbar-right">
          <span>
            {me.name || me.sub} {currentRole ? <span className="pill">{currentRole}</span> : null}
          </span>
          <button className="btn" onClick={handleLogout}>
            Sign out
          </button>
        </div>
      </header>

      {error ? (
        <div className="banner-error">
          <span>{error}</span>
          <button className="btn" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      ) : null}

      <div className="main-grid">
        <aside className="sidebar">
          <div className="sidebar-filters">
            {(['all', 'open', 'closed'] as const).map((tab) => (
              <button
                key={tab}
                className={`tab-btn ${statusFilter === tab ? 'active' : ''}`}
                onClick={() => setStatusFilter(tab)}
              >
                {tab[0].toUpperCase() + tab.slice(1)}
              </button>
            ))}
          </div>

          <div className="conv-list">
            {loadingList && conversations.length === 0 ? (
              <div className="empty-state">Loading conversations…</div>
            ) : conversations.length === 0 ? (
              <div className="empty-state">No conversations in {workspace} yet.</div>
            ) : (
              <>
                {conversations.map((c) => (
                  <button
                    key={c.contact}
                    className={`conv-item ${selectedContact === c.contact ? 'selected' : ''}`}
                    onClick={() => setSelectedContact(c.contact)}
                  >
                    <div className="conv-row">
                      <span className="conv-contact">{c.contact}</span>
                      <span className="conv-time">{formatTime(c.lastMessageAt)}</span>
                    </div>
                    <div className="conv-preview">
                      {c.lastPreview
                        ? `${c.lastPreview.direction === 'outbound' ? 'You: ' : ''}${c.lastPreview.text}`
                        : 'No messages'}
                    </div>
                    <div className="conv-meta">
                      <span className={`pill ${c.status === 'closed' ? 'pill-closed' : ''}`}>
                        {c.status}
                      </span>
                      <span>
                        {c.assignee
                          ? c.assignee === me.sub
                            ? 'Assigned to you'
                            : `Assigned: ${c.assignee}`
                          : 'Unassigned'}
                      </span>
                    </div>
                  </button>
                ))}
                {nextCursor ? (
                  <div style={{ padding: 12, textAlign: 'center' }}>
                    <button
                      className="btn"
                      disabled={loadingList}
                      onClick={() => void loadConversations(workspace, statusFilter, nextCursor)}
                    >
                      {loadingList ? 'Loading…' : 'Load more'}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>
        </aside>

        <section className="thread-pane">
          {!selectedContact ? (
            <div className="empty-state">Select a conversation to read messages and reply.</div>
          ) : (
            <>
              <div className="thread-header">
                <div>
                  <strong>{selectedContact}</strong>{' '}
                  <span className={`pill ${activeConv?.status === 'closed' ? 'pill-closed' : ''}`}>
                    {activeConv?.status || 'open'}
                  </span>{' '}
                  <span style={{ color: '#64748b', fontSize: 13 }}>
                    {activeConv?.assignee
                      ? activeConv.assignee === me.sub
                        ? 'Claimed by you'
                        : `Claimed by ${activeConv.assignee}`
                      : 'Unclaimed'}
                  </span>
                </div>

                <div className="thread-actions">
                  <button
                    className="btn"
                    disabled={
                      claiming ||
                      (activeConv?.assignee !== null &&
                        activeConv?.assignee !== undefined &&
                        activeConv?.assignee !== me.sub)
                    }
                    onClick={handleClaim}
                  >
                    {activeConv?.assignee === me.sub
                      ? 'Claimed'
                      : activeConv?.assignee
                        ? `Held by ${activeConv.assignee}`
                        : claiming
                          ? 'Claiming…'
                          : 'Claim'}
                  </button>
                  <button className="btn" onClick={handleToggleStatus}>
                    {activeConv?.status === 'closed' ? 'Reopen' : 'Close'}
                  </button>
                </div>
              </div>

              <div className="messages-scroll">
                {loadingThread ? (
                  <div className="empty-state">Loading thread…</div>
                ) : messages.length === 0 ? (
                  <div className="empty-state">No messages yet. Send the first reply below.</div>
                ) : (
                  messages.map((m) => (
                    <div key={m.id} className={`msg-row ${m.direction}`}>
                      <div className="msg-bubble">{m.text}</div>
                      <div className="msg-sub">
                        <span>{formatTime(m.at)}</span>
                        {m.direction === 'outbound' && m.status ? (
                          <span
                            className={
                              m.status === 'delivered'
                                ? 'status-delivered'
                                : m.status === 'failed'
                                  ? 'status-failed'
                                  : ''
                            }
                          >
                            {m.status}
                          </span>
                        ) : null}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="notes-panel">
                <div className="notes-header">
                  <span>Private Team Notes (E2EE)</span>
                  <span>{notes.length} note(s)</span>
                </div>
                {notes.length > 0 ? (
                  <div className="notes-list">
                    {notes.map((n) => (
                      <div key={n.id} className="note-item">
                        <div className="note-meta">
                          {n.authorSub} · {formatTime(n.createdAt)}
                        </div>
                        <div>{n.text}</div>
                      </div>
                    ))}
                  </div>
                ) : null}
                <form className="note-form" onSubmit={handleAddNote}>
                  <input
                    type="text"
                    placeholder="Add encrypted internal note (agents only)…"
                    value={noteText}
                    onChange={(e) => setNoteText(e.target.value)}
                  />
                  <button className="btn" type="submit" disabled={savingNote || !noteText.trim() || !agentKeys}>
                    {savingNote ? 'Encrypting…' : 'Add note'}
                  </button>
                </form>
              </div>

              <form className="composer" onSubmit={handleSendReply}>
                <textarea
                  placeholder={`Reply to ${selectedContact}…`}
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      void handleSendReply(e);
                    }
                  }}
                />
                <button className="btn btn-primary" type="submit" disabled={sending || !replyText.trim()}>
                  {sending ? 'Sending…' : 'Send'}
                </button>
              </form>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
