export type WorkspaceRole = 'admin' | 'agent';

export interface WorkspaceMembership {
  id: string;
  role: WorkspaceRole;
}

export interface UserSession {
  sub: string;
  name?: string;
  email?: string;
  workspaces: WorkspaceMembership[];
}

export interface ConversationDoc {
  workspace: string;
  contact: string;
  assignee: string | null;
  status: 'open' | 'closed';
  lastMessageAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface InboundMessageDoc {
  workspace: string;
  contact: string;
  messageId: string;
  eventId: string;
  text: string;
  occurredAt: Date;
  createdAt: Date;
}

export type OutboundStatus = 'queued' | 'sent' | 'delivered' | 'failed';

export interface OutboundMessageDoc {
  workspace: string;
  contact: string;
  clientRef: string;
  text: string;
  status: OutboundStatus;
  sendState: 'pending' | 'accepted' | 'failed_perm';
  pigeonMessageId: string | null;
  attempts: number;
  nextAttemptAt: Date;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface WsEventDoc {
  workspace: string;
  seq: number;
  type: string;
  contact?: string;
  message_id?: string;
  client_ref?: string;
  status?: string;
  assignee?: string | null;
  text?: string;
  occurred_at?: string;
  createdAt: Date;
}
