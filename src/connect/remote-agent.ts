/**
 * @llm-note
 *   Dependencies: imports from [src/connect/types, src/connect/endpoint, src/connect/auth, src/connect/chat-item-mapper, src/address]
 *   Data flow: ensureConnected() opens persistent WS + INIT auth → input() sends INPUT on existing WS → handleMessage() dispatches events → resolves on OUTPUT | input() has no wall-clock deadline (ask_user runs pend on the human); the 60s-silence ping monitor detects dead connections
 *   State/Effects: owns persistent WebSocket + mutable _chatItems + _currentSession
 *   Integration: public API consumed by connect() factory and React useAgentForHuman hook
 *   Cross-repository boundary: Core owns the native provider event vocabulary in
 *     `connectonion/core/provider_events.py`; `chat-item-mapper.ts` normalizes it;
 *     O Chat owns only safe Work Room rendering (`docs/WORKROOM.md`). Provider
 *     revisions and Stop acknowledgements are authority-bearing: never synthesize
 *     them here to make an older Host or UI appear current.
 *
 * Connect process (first input() on a fresh agent):
 *
 *   input(prompt)
 *     │ adds user chat item, status='working'
 *     ▼
 *   _ensureConnected() ── ws open ──► send CONNECT {session_id?, signed payload}
 *     │                              30s deadline starts
 *     │
 *     │   ┌─────────────── host reply ────────────────┐
 *     │   ▼                                           ▼
 *     │ CONNECTED {session_id, status}        ONBOARD_REQUIRED (trust gate)
 *     │   │ resolves the pending promise        │ 30s deadline CLEARED — a human
 *     │   │                                     │ is typing an invite code now
 *     │   │                                     ▼
 *     │   │                              UI collects code → send ONBOARD_SUBMIT (signed)
 *     │   │                                     │
 *     │   │                              ONBOARD_SUCCESS, then the host finishes
 *     │   │                              the interrupted CONNECT itself and sends
 *     │   │                              CONNECTED ──┐ (no client retry: resending
 *     │   ◄──────────────────────────────────────────┘  INPUT here would double-run)
 *     ▼
 *   send INPUT {input_id, prompt} ──► streaming events (thinking/tool_call/agent_image/
 *   ask_user/...) mapped into _chatItems ──► OUTPUT resolves input()
 *
 *   Right after CONNECTED the Host also pushes AGENT_PROFILE (the authenticated
 *   answer to "who are you" — every skill, not the public subset /info returns)
 *   and CONTROL_CENTER_SNAPSHOT. Both land on the agent as `profile` / `controlCenterHtml`.
 *
 *   Failure paths: ws error/close or 60s ping silence → _handleConnectionLoss →
 *   rejects pending connect/input; ERROR frame → _error set, input() rejected.
 *   reconnect(sessionId) is the same shape but sends CONNECT with the stored
 *   session and a 60s timer — connection establishment is the only bounded wait.
 */
import * as address from '../address';
import {
  AgentInfo, AgentStatus, ChatItem, ChatItemType, ConnectionState, ControlCenterAppDescriptor, ControlCenterState, ControlCenterCommand,
  ConnectOptions, Mode, PlanEntry, ProviderApprovalPresentation, ProviderInputAcknowledgement, ProviderInterruptAcknowledgement, ProviderPermissionAcknowledgement, RemoteSessionStatus, ResolvedEndpoint, Response, SessionChangeSet, SessionGetOptions, SessionGetResult, SessionMetadataPatch, SessionRecord, SessionSnapshot, SessionState, SessionSummary, SessionSyncOptions, SessionSyncResult, WebSocketCtor, WebSocketLike,
} from './types';
import {
  AgentInfoSource, getWebSocketCtor, generateUUID, normalizeRelayUrl, resolveEndpoint, toAgentInfo,
} from './endpoint';
import { ensureSigner, signPayload, type MessageSigner } from './auth';
import { mapEventToChatItem, normalizeProviderInvocationSnapshot, normalizeProviderPermissionState } from './chat-item-mapper';
import {
  OIP_PROTOCOL,
  OIP_REQUESTED_EXTENSIONS,
  OipCompatibilityError,
  supportsOip,
  supportsSessionSync,
} from './protocol';
import { isMode, normalizeChatItems, normalizeSessionState, validatedModeState } from './mode';
import {
  ApprovalRejectMode,
  HostSessionModeState,
  decodeLegacyPlanUpdate,
  hostSessionModeState,
  normalizePlanEntries,
} from './wire-events';

const CONTROL_CENTER_CAPABILITIES = new Set([
  'camera', 'microphone', 'geolocation', 'clipboard-read', 'clipboard-write', 'fullscreen',
]);

function isControlCenterAppDescriptor(value: unknown): value is ControlCenterAppDescriptor {
  if (!value || typeof value !== 'object') return false;
  const app = value as Partial<ControlCenterAppDescriptor>;
  return app.schema === 'connectonion.control-app/1'
    && typeof app.revision === 'string'
    && /^sha256:[a-f0-9]{64}$/.test(app.revision)
    && typeof app.url === 'string'
    && app.sdk_version === '1'
    && Boolean(app.review && ['reviewing', 'approved', 'blocked'].includes(app.review.status))
    && (app.capabilities === undefined || (
      Array.isArray(app.capabilities)
      && app.capabilities.every(capability => CONTROL_CENTER_CAPABILITIES.has(capability))
    ));
}

interface PendingApproval {
  chatItemId: string;
  /**
   * The `id` the Host stamped on `approval_needed`, sent back as `request_id`.
   * Undefined only when the Host stamped none (older Hosts); a locally
   * generated chat item id is never sent, because a Host that checks ids
   * would refuse a made-up one as stale.
   */
  requestId?: string;
  answered: boolean;
}

interface PendingModeChange {
  requestId: string;
  sessionId: string;
  mode: Mode;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingProviderInterrupt {
  requestId: string;
  invocationId: string;
  stateRevision: number;
  resolve: (acknowledgement: ProviderInterruptAcknowledgement) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingProviderInput {
  requestId: string;
  invocationId: string;
  stateRevision: number;
  resolve: (acknowledgement: ProviderInputAcknowledgement) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingProviderPermission {
  requestId: string;
  invocationId: string;
  optionId: string;
  observedRevision: number;
  resolve: (acknowledgement: ProviderPermissionAcknowledgement) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ReconnectReadyWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

interface PendingSessionRequest {
  expectedTypes: ReadonlySet<string>;
  resolve: (frame: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const MODE_CHANGE_TIMEOUT_MS = 30000;
const PROVIDER_INTERRUPT_ACK_TIMEOUT_MS = 10000;
// The Host confirms a native message only after the provider has started its
// matching turn. Claude Code startup can take longer than ten seconds.
const PROVIDER_INPUT_ACK_TIMEOUT_MS = 60000;
const PROVIDER_PERMISSION_ACK_TIMEOUT_MS = 10000;
const SESSION_SYNC_TIMEOUT_MS = 30000;
const WEBSOCKET_OPEN = 1;

export class SessionSyncError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'SessionSyncError';
  }
}

function sessionSummary(value: unknown): SessionSummary | null {
  if (typeof value !== 'object' || value === null) return null;
  const item = value as Record<string, unknown>;
  if (
    typeof item.session_id !== 'string' || !item.session_id
    || typeof item.title !== 'string'
    || typeof item.created_at !== 'string'
    || typeof item.updated_at !== 'string'
    || !Number.isSafeInteger(item.revision) || (item.revision as number) < 1
    || !Number.isSafeInteger(item.last_sequence) || (item.last_sequence as number) < 0
    || !['idle', 'running', 'waiting'].includes(String(item.activity))
  ) return null;
  return { ...item } as unknown as SessionSummary;
}

function sessionRecord(value: unknown): SessionRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const item = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(item.sequence) || (item.sequence as number) < 1
    || typeof item.record_id !== 'string' || !item.record_id
    || !['input', 'output', 'event', 'request'].includes(String(item.kind))
    || typeof item.occurred_at !== 'string'
    || typeof item.data !== 'object' || item.data === null
  ) return null;
  return { ...item } as unknown as SessionRecord;
}

function approvalRejectMode(value: unknown): ApprovalRejectMode {
  return value === 'reject_soft' || value === 'reject_explain'
    ? value
    : 'reject_hard';
}

function providerInterruptError(reason: unknown): Error {
  if (reason === 'not_active') {
    return new Error('The provider run is no longer active. Try again.');
  }
  if (reason === 'invalid_request') {
    return new Error('The stop request was invalid. Try again.');
  }
  if (reason === 'state_changed') {
    return new Error('The provider state changed before the stop request. Wait for the Work Room to refresh, then try again.');
  }
  if (reason === 'state_unconfirmed' || reason === 'invalid_revision') {
    return new Error('The Host could not confirm the current provider state. Refresh the Work Room, then try again.');
  }
  return new Error('The Host rejected the stop request. Try again.');
}

function providerInputError(reason: unknown): Error {
  if (reason === 'provider_start_failed') return new Error('Claude Code could not start this turn. Check the terminal, then try again.');
  if (reason === 'not_active') return new Error('This provider session is not available to continue. Refresh the Work Room and try again.');
  if (reason === 'unsupported_provider') return new Error('This provider does not support direct Work Room messages.');
  if (reason === 'state_changed') return new Error('The provider changed state before the message was sent. Wait for the Work Room to refresh, then try again.');
  if (reason === 'state_unconfirmed') return new Error('The Host could not confirm the provider state. Refresh the Work Room, then try again.');
  if (reason === 'invalid_request' || reason === 'invalid_revision') return new Error('The message could not be sent. Check it and try again.');
  return new Error('The Host rejected the provider message. Try again.');
}

function providerPermissionError(reason: unknown): Error {
  if (reason === 'operator_required') return new Error('Only the Host Operator can change provider permissions.');
  if (reason === 'ceiling_denied') return new Error('The Host permission ceiling does not allow that provider profile.');
  if (reason === 'confirmation_required') return new Error('Confirm the provider Full Access risk before applying it.');
  if (reason === 'stale_revision') return new Error('The provider state changed. Refresh the Work Room and try again.');
  if (reason === 'not_owner' || reason === 'not_found') return new Error('This provider Work Room is not available to change.');
  return new Error('The Host rejected the provider permission change.');
}

function providerStateRevision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

const directMessageProviders = new Set(['codex', 'claude_code']);

function providerApprovalContext(data: Record<string, unknown>) {
  const provider = data.provider;
  const invocationId = data.invocationId;
  const parentToolCallId = data.parentToolCallId;
  const activityId = data.activityId;
  if (
    (provider !== 'codex' && provider !== 'claude_code')
    || typeof invocationId !== 'string' || !invocationId
    || typeof parentToolCallId !== 'string' || !parentToolCallId
  ) return {};
  return {
    provider,
    providerInvocationId: invocationId,
    parentToolCallId,
    ...(typeof activityId === 'string' && activityId && { activityId }),
  };
}

const PROVIDER_APPROVAL_ACTIONS = new Set([
  'Run a workspace command',
  'Compile the requested C11 program',
  'Compile the requested C program',
  'Compile and run the requested tests',
  'Run the requested tests',
  'Run the requested program',
  'Inspect the workspace',
  'Make workspace file changes',
  'Expand provider permissions',
  'Perform a provider action',
]);
const PROVIDER_APPROVAL_REASONS = new Set([
  'Codex requested approval to continue',
  'Claude Code requested approval to continue',
  'Compile the requested workspace files before continuing',
  'Verify the requested workspace changes before continuing',
  'Verify the requested program before continuing',
  'Check the requested workspace result before continuing',
  'Apply the requested workspace file changes',
  'Review the requested permission expansion',
]);
const PROVIDER_APPROVAL_SCOPES = {
  workroom: 'This Work Room only',
  elevated: 'Outside this Work Room',
  unknown: 'Boundary could not be verified',
} as const;

function providerFileName(file: string): string {
  let normalized = file.split('\\').join('/');
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  const lastSeparator = normalized.lastIndexOf('/');
  return normalized.slice(lastSeparator + 1, lastSeparator + 129);
}

function providerApprovalPresentation(
  data: Record<string, unknown>,
): ProviderApprovalPresentation | undefined {
  const raw = data.providerApproval;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const classification = value.scopeClassification;
  const action = value.action;
  const scope = value.scope;
  const reason = value.reason;
  if (
    (classification !== 'workroom' && classification !== 'elevated' && classification !== 'unknown')
    || typeof action !== 'string' || !PROVIDER_APPROVAL_ACTIONS.has(action)
    || scope !== PROVIDER_APPROVAL_SCOPES[classification]
    || typeof reason !== 'string' || !PROVIDER_APPROVAL_REASONS.has(reason)
    || typeof value.allowOnce !== 'boolean'
    || typeof value.allowSession !== 'boolean'
  ) return undefined;
  const files = Array.isArray(value.files)
    ? [...new Set(value.files
      .filter((file): file is string => typeof file === 'string')
      .map(providerFileName)
      .filter(Boolean)
    )]
      .slice(0, 8)
    : undefined;
  return {
    action,
    scope: scope as string,
    reason,
    scopeClassification: classification as ProviderApprovalPresentation['scopeClassification'],
    // `unknown` is not a narrower Work Room. Rendering an allow control for
    // an incomplete or legacy envelope would turn a malformed scope into a
    // fail-open approval path, so only Core's explicit workroom boundary can
    // preserve an allow flag.
    allowOnce: classification === 'workroom' ? value.allowOnce : false,
    allowSession: classification === 'workroom' ? value.allowSession : false,
    ...(files?.length && { files }),
  };
}

export class RemoteAgent {
  readonly address: string;

  _keys?: address.AddressData;
  _signer?: MessageSigner;
  _relayUrl: string;
  _directUrl?: string;
  _resolvedEndpoint?: ResolvedEndpoint;
  _endpointResolutionAttempted = false;
  _sessionSyncOnly = false;
  _WS: WebSocketCtor;

  // Public reactive state
  _status: AgentStatus = 'idle';
  _connectionState: ConnectionState = 'disconnected';
  private _hasConnected = false;
  _currentSession: SessionState | null = null;
  _chatItems: ChatItem[] = [];
  _error: Error | null = null;

  // Latest Control Center page pushed by the Host (on connect + after each run).
  _controlCenterHtml: string | null = null;

  // Kept separate from that page's HTML so markup cannot opt itself into
  // executable iframe mode. Only the authenticated Host can publish this frame.
  _controlCenterApp: ControlCenterAppDescriptor | null = null;
  _controlCenterState: ControlCenterState | null = null;

  // The agent's own account of itself, pushed once right after CONNECTED.
  // This is the *authenticated* answer: /info and the relay directory are open to
  // anyone who can reach the agent, so they publish a filtered subset (project-tree
  // skills only). This frame arrives past the signature check and the trust gate,
  // so it carries the full picture — every skill, the model, the balance. Null until
  // it lands, which is also the honest state for an unauthenticated viewer.
  _profile: AgentInfo | null = null;

  // Persistent WebSocket
  private _ws: WebSocketLike | null = null;
  private _authenticated = false;
  private _modeState: HostSessionModeState | null = null;
  private _interruptSent = false;
  private _pendingProviderInterrupt: PendingProviderInterrupt | null = null;
  private _pendingProviderInput: PendingProviderInput | null = null;
  private _pendingProviderPermission: PendingProviderPermission | null = null;

  // Promise resolution for current input() call
  private _inputResolve: ((value: Response) => void) | null = null;
  private _inputReject: ((reason?: unknown) => void) | null = null;
  private _inputTimer: ReturnType<typeof setTimeout> | null = null;
  private _pendingInputMessage: Record<string, unknown> | null = null;
  private _inputRecoverable = false;
  private _authenticationRecoveryAttempted = false;

  // PING/PONG health check
  private _lastActivityTime = 0;
  private _pingTimer: ReturnType<typeof setInterval> | null = null;
  private _sessionStatusWaiters = new Map<string, {
    resolves: Array<(status: RemoteSessionStatus) => void>;
    timer: ReturnType<typeof setTimeout>;
  }>();

  // Callback + promise for ensureConnected
  private _connectResolve: ((data: Record<string, unknown>) => void) | null = null;
  private _connectReject: ((reason?: unknown) => void) | null = null;
  private _connectTimer: ReturnType<typeof setTimeout> | null = null;

  // In-flight connect attempt. The `_ws && _authenticated` fast path only covers a
  // *finished* connect, so without this a second caller during the (up to 30s)
  // CONNECT window would open a second WebSocket and overwrite _ws plus
  // _connectResolve/_connectReject/_connectTimer — orphaning the first caller's
  // promise and leaking the first socket and its ping monitor. Cleared when the
  // attempt settles so a failed connect can be retried.
  private _connecting: Promise<void> | null = null;
  private _reconnecting: Promise<Response> | null = null;
  private _reconnectReadyWaiters: ReconnectReadyWaiter[] = [];
  private _pendingApproval: PendingApproval | null = null;
  // ask_user chat item ids that the Host stamped, as opposed to ids React
  // generated for an id-less event. Only these may be sent as `request_id`.
  private _hostAskUserIds = new Set<string>();
  private _pendingModeChange: PendingModeChange | null = null;
  private _sessionSyncSupported = false;
  private _pendingSessionRequests = new Map<string, PendingSessionRequest>();
  private _sessionChangeListener: ((changes: SessionChangeSet) => void) | null = null;
  private _connectionEpoch = 0;

  _onMessage: (() => void) | null = null;
  set onMessage(fn: (() => void) | null) { this._onMessage = fn; }

  constructor(agentAddress: string, options: ConnectOptions = {}) {
    this.address = agentAddress;
    this._relayUrl = normalizeRelayUrl(options.relayUrl || 'wss://oo.openonion.ai');
    this._directUrl = options.directUrl?.replace(/\/$/, '');
    this._WS = options.wsCtor || getWebSocketCtor();
    this._sessionSyncOnly = options.sessionSyncOnly === true;
    if (options.keys) this._keys = options.keys;
    if (options.signer) this._signer = options.signer;
  }

  // --- Public getters ---

  get agentAddress(): string { return this.address; }
  get status(): AgentStatus { return this._status; }
  get connectionState(): ConnectionState { return this._connectionState; }
  get currentSession(): SessionState | null { return this._currentSession; }
  get ui(): ChatItem[] { return this._chatItems; }
  get mode(): Mode { return this._currentSession?.mode || 'auto'; }
  get turnsLeft(): number | null { return this._currentSession?.turns_left ?? null; }
  get plan(): ReadonlyArray<PlanEntry> {
    return this._currentSession?.plan?.map((entry) => ({ ...entry })) ?? [];
  }
  get availableModes(): ReadonlyArray<HostSessionModeState['availableModes'][number]> {
    return this._modeState?.availableModes.map((mode) => ({ ...mode })) ?? [];
  }
  get modeChangePending(): boolean { return this._pendingModeChange !== null; }
  get error(): Error | null { return this._error || null; }
  get controlCenterHtml(): string | null { return this._controlCenterHtml; }
  /** @deprecated Renamed to `controlCenterHtml`. */
  get dashboardHtml(): string | null { return this._controlCenterHtml; }
  get controlCenterApp(): ControlCenterAppDescriptor | null { return this._controlCenterApp; }
  get controlCenterState(): ControlCenterState | null { return this._controlCenterState; }

  async controlCenterCommand(action: ControlCenterCommand, payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const response = await this._requestSessionFrame({type:'CONTROL_CENTER_COMMAND', action, payload}, ['CONTROL_CENTER_RESULT']);
    if (response.ok !== true) {
      const error = response.error as {message?: string} | undefined;
      throw new Error(error?.message || 'Control Center command was rejected');
    }
    return response.result as Record<string, unknown>;
  }
  async wikiRead(): Promise<string> {
    const response = await this._requestSessionFrame({type: 'WIKI_READ'}, ['WIKI_RESULT']);
    if (response.ok !== true || typeof response.html !== 'string') {
      throw new Error(typeof response.error === 'string' ? response.error : 'Wiki could not be loaded');
    }
    return response.html;
  }
  /** One question to the owner's co rem on the Host, over the same signed WIKI_READ channel: a page
   *  as the reader draws it (`{op: 'page', record}`), or a store query (`records`, `record`, `search`).
   *  The remote reader boots light and asks for each page as it opens (connectonion#3699). */
  async wikiQuery(params: Record<string, unknown>): Promise<unknown> {
    const response = await this._requestSessionFrame({...params, type: 'WIKI_READ'}, ['WIKI_RESULT']);
    if (response.ok !== true) {
      throw new Error(typeof response.error === 'string' ? response.error : 'co rem query failed');
    }
    return response.result;
  }
  get profile(): AgentInfo | null { return this._profile; }
  get sessionSyncSupported(): boolean { return this._sessionSyncSupported; }

  // --- Public API ---

  /**
   * Open the authenticated WebSocket without sending input. Lets a landing/draft
   * view receive the Host's on-connect CONTROL_CENTER_SNAPSHOT before the first input().
   * Idempotent — a no-op if already connected, and concurrent calls share the one
   * in-flight handshake rather than racing to open a second socket. On failure the
   * error is stored on the agent and flushed to subscribers before rethrowing.
   */
  async connect(): Promise<void> {
    const connectionEpoch = this._connectionEpoch;
    try {
      await this._ensureConnected();
    } catch (err) {
      if (connectionEpoch !== this._connectionEpoch) throw err;
      // Mirror input()'s failure handling: fire-and-forget callers (the React hook)
      // only observe state through onMessage, so without this an eager connect
      // fails completely silently — no error, no state change, nothing to retry on.
      this._error = err instanceof Error ? err : new Error(String(err));
      this._onMessage?.();
      throw err;
    }
  }

  /** Discover every retained chat owned by this browser identity. */
  async syncSessions(options: SessionSyncOptions = {}): Promise<SessionSyncResult> {
    const sessions: SessionSummary[] = [];
    const removedSessionIds: string[] = [];
    let pageToken: string | undefined;
    let cursor: string | undefined;
    do {
      const frame = await this._requestSessionFrame({
        type: 'SESSION_SYNC',
        ...(pageToken
          ? { page_token: pageToken }
          : options.cursor ? { cursor: options.cursor } : {}),
        ...(options.limit !== undefined && { limit: options.limit }),
        include_archived: options.includeArchived ?? false,
      }, ['SESSION_SYNC_RESULT']);
      const page = Array.isArray(frame.sessions)
        ? frame.sessions.map(sessionSummary)
        : [];
      if (!Array.isArray(frame.sessions) || page.some(item => item === null)) {
        throw new SessionSyncError('invalid_response', 'Host returned an invalid session index');
      }
      const removed = frame.removed_session_ids;
      if (!Array.isArray(removed) || removed.some(
        item => typeof item !== 'string' || !item,
      )) {
        throw new SessionSyncError('invalid_response', 'Host returned invalid removed sessions');
      }
      sessions.push(...page as SessionSummary[]);
      removedSessionIds.push(...removed as string[]);
      pageToken = typeof frame.next_page_token === 'string'
        ? frame.next_page_token
        : undefined;
      if (!pageToken) cursor = typeof frame.cursor === 'string' ? frame.cursor : undefined;
    } while (pageToken);
    if (!cursor) {
      throw new SessionSyncError('invalid_response', 'Host omitted the final session cursor');
    }
    return { sessions, removedSessionIds, cursor };
  }

  /** Retrieve one revision-consistent retained transcript. */
  async getSession(
    sessionId: string,
    options: SessionGetOptions = {},
  ): Promise<SessionGetResult> {
    const records: SessionRecord[] = [];
    let pageToken: string | undefined;
    let summary: SessionSummary | null = null;
    let snapshotRevision: number | undefined;
    do {
      const frame = await this._requestSessionFrame({
        type: 'SESSION_GET',
        session_id: sessionId,
        ...(pageToken
          ? { page_token: pageToken }
          : options.ifRevision !== undefined ? { if_revision: options.ifRevision } : {}),
        ...(options.limit !== undefined && { limit: options.limit }),
      }, pageToken
        ? ['SESSION_SNAPSHOT']
        : ['SESSION_SNAPSHOT', 'SESSION_NOT_MODIFIED']);
      if (frame.type === 'SESSION_NOT_MODIFIED') {
        if (!Number.isSafeInteger(frame.revision) || (frame.revision as number) < 1) {
          throw new SessionSyncError('invalid_response', 'Host returned an invalid revision');
        }
        return { notModified: true, revision: frame.revision as number };
      }
      const pageSummary = sessionSummary(frame.summary);
      const revision = frame.snapshot_revision;
      const pageRecords = Array.isArray(frame.records)
        ? frame.records.map(sessionRecord)
        : [];
      if (
        !pageSummary
        || !Number.isSafeInteger(revision) || (revision as number) < 1
        || !Array.isArray(frame.records) || pageRecords.some(item => item === null)
        || (snapshotRevision !== undefined && snapshotRevision !== revision)
      ) {
        throw new SessionSyncError('invalid_response', 'Host returned an invalid session snapshot');
      }
      summary = pageSummary;
      snapshotRevision = revision as number;
      records.push(...pageRecords as SessionRecord[]);
      pageToken = typeof frame.next_page_token === 'string'
        ? frame.next_page_token
        : undefined;
    } while (pageToken);
    if (!summary || snapshotRevision === undefined) {
      throw new SessionSyncError('invalid_response', 'Host returned an empty session snapshot');
    }
    return {
      notModified: false,
      summary,
      snapshotRevision,
      records,
    } satisfies SessionSnapshot;
  }

  /** Rename or archive one retained chat using optimistic concurrency. */
  async updateSession(
    sessionId: string,
    patch: SessionMetadataPatch,
    ifRevision: number,
  ): Promise<SessionSummary> {
    const frame = await this._requestSessionFrame({
      type: 'SESSION_UPDATE',
      session_id: sessionId,
      if_revision: ifRevision,
      patch,
    }, ['SESSION_UPDATED']);
    const summary = sessionSummary(frame.summary);
    if (!summary) {
      throw new SessionSyncError('invalid_response', 'Host returned an invalid updated session');
    }
    return summary;
  }

  /** Start or replace the connection's lightweight retained-chat watch. */
  async watchSessions(
    cursor: string,
    listener: (changes: SessionChangeSet) => void,
    includeArchived = false,
  ): Promise<void> {
    const previous = this._sessionChangeListener;
    this._sessionChangeListener = listener;
    try {
      await this._requestSessionFrame({
        type: 'SESSION_WATCH',
        cursor,
        include_archived: includeArchived,
      }, ['SESSION_WATCHED']);
    } catch (error) {
      if (this._sessionChangeListener === listener) this._sessionChangeListener = previous;
      throw error;
    }
  }

  /** Stop delivering watch notifications locally; socket close stops Host polling. */
  stopSessionWatch(listener?: (changes: SessionChangeSet) => void): void {
    if (!listener || this._sessionChangeListener === listener) {
      this._sessionChangeListener = null;
    }
  }

  /** An app owns only the idle turn it starts; cancellation cannot stop other work. */
  async inputFromControlCenter(prompt: string, signal?: AbortSignal): Promise<Response> {
    if (this._status !== 'idle') throw new Error('Agent is busy; wait for the current turn');
    if (signal?.aborted) throw new Error('Control Center action cancelled');
    return this.input(prompt, {signal});
  }

  async input(prompt: string, options?: {
    images?: string[];
    files?: import('./types').FileAttachment[];
    /** Re-run the last user turn without duplicating its transcript item. */
    retry?: boolean;
    signal?: AbortSignal;
  }): Promise<Response> {
    const connectionEpoch = this._connectionEpoch;
    const lastUser = [...this._chatItems].reverse().find((item) => item.type === 'user');
    if (!options?.retry || lastUser?.type !== 'user' || lastUser.content !== prompt) {
      this._addChatItem({ type: 'user', content: prompt, images: options?.images, files: options?.files });
    }

    const isInterjection = this._status === 'working' && this._inputResolve !== null;

    if (!isInterjection) {
      this._interruptSent = false;
      this._addChatItem({ type: 'thinking', id: '__optimistic__', status: 'running' });
      this._status = 'working';
    }
    this._error = null;
    this._onMessage?.();

    try {
      await this._ensureConnected();
      if (options?.signal?.aborted) throw new Error('Control Center action cancelled');
    } catch (err) {
      if (connectionEpoch !== this._connectionEpoch) throw err;
      // Restore the status machine before rethrowing: fire-and-forget callers
      // (useAgentForHuman) only observe state via onMessage, and without this
      // a connection/signing failure leaves the UI stuck on 'working' forever.
      this._error = err instanceof Error ? err : new Error(String(err));
      this._clearPlaceholder();
      const onboarding = this._chatItems.some(
        (item) => item.type === 'onboard_required',
      );
      this._status = onboarding ? 'waiting' : 'idle';
      this._onMessage?.();
      throw err;
    }

    const inputId = generateUUID();
    const isDirect = this._isDirect();

    const msg: Record<string, unknown> = { type: 'INPUT', input_id: inputId, prompt };
    if (options?.images?.length) msg.images = options.images;
    if (options?.files?.length) msg.files = options.files.map(f => ({ name: f.name, data: f.dataUrl }));
    if (!isDirect) msg.to = this.address;

    try {
      this._pendingInputMessage = msg;
      if (!isInterjection) {
        this._inputRecoverable = true;
        this._authenticationRecoveryAttempted = false;
      }
      this._sendAuthenticated(msg);
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      this._error = error;
      this._clearPlaceholder();
      this._status = 'idle';
      this._onMessage?.();
      throw error;
    }

    if (isInterjection) {
      return new Promise<Response>((resolve, reject) => {
        const prevResolve = this._inputResolve!;
        const prevReject = this._inputReject!;
        this._inputResolve = (r) => { prevResolve(r); resolve(r); };
        this._inputReject = (e) => { prevReject(e); reject(e); };
      });
    }

    // No overall deadline: interactive runs legitimately pend for as long as
    // ask_user waits on the human. Dead connections are detected by the ping
    // monitor (60s silence -> close -> _handleConnectionLoss rejects).
    const abort = () => this.interrupt();
    const result = new Promise<Response>((resolve, reject) => {
      this._inputResolve = resolve;
      this._inputReject = reject;
    });
    options?.signal?.addEventListener('abort', abort, {once:true});
    if (options?.signal?.aborted) abort();
    return result.finally(() => options?.signal?.removeEventListener('abort', abort));
  }

  reconnect(sessionId?: string): Promise<Response> {
    const sid = sessionId || this._currentSession?.session_id;
    if (!sid) return Promise.reject(new Error('No session to reconnect'));
    if (this._hasReadyConnection()) {
      return Promise.resolve({ text: '', done: true });
    }
    // connect() and reconnect() are two entry points to the same one-session
    // transport. A hydration callback can race the page's eager connect; let the
    // authenticated handshake finish instead of replacing its socket mid-flight.
    if (this._connecting) {
      return this._connecting.then(() => ({ text: '', done: true }));
    }
    if (this._reconnecting) return this._reconnecting;

    const attempt = this._doReconnect(sid);
    let tracked: Promise<Response>;
    tracked = attempt.catch((cause) => {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (this._reconnecting === tracked) {
        this._error = error;
        this._status = 'idle';
        this._connectionState = 'disconnected';
        this._settleReconnectReady(error);
        this._onMessage?.();
      }
      throw error;
    });
    this._reconnecting = tracked;
    const clear = () => {
      if (this._reconnecting === tracked) this._reconnecting = null;
    };
    tracked.then(clear, clear);
    return tracked;
  }

  private async _doReconnect(sid: string): Promise<Response> {
    // A live authenticated socket already receives this session's pending output.
    // Only a genuinely unavailable transport reaches this replacement path.
    this._closeWs();

    if (!this._currentSession) this._currentSession = { session_id: sid };
    this._status = 'working';
    this._connectionState = 'reconnecting';
    this._onMessage?.();

    this._signer = await ensureSigner(this._signer, this._keys);
    await this._resolveEndpointOnce();

    const payload: Record<string, unknown> = {
      timestamp: Math.floor(Date.now() / 1000),
      nonce: generateUUID(),
      extensions: OIP_REQUESTED_EXTENSIONS,
      ...(this._sessionSyncOnly && { session_sync_only: 1 }),
    };
    payload.to = this.address;
    const signed = await signPayload(this._signer, payload);

    const { wsUrl, isDirect } = this._resolveWsUrl();
    const ws = new this._WS(wsUrl);
    this._ws = ws;

    return new Promise<Response>((resolve, reject) => {
      this._inputResolve = resolve;
      this._inputReject = reject;
      this._inputTimer = setTimeout(() => {
        this._settleInput();
        this._status = 'idle';
        this._connectionState = 'disconnected';
        this._onMessage?.();
        reject(new Error('Reconnect timed out'));
      }, 60000);

      ws.onopen = () => {
        this._lastActivityTime = Date.now();
        this._startPingMonitor();

        // Send CONNECT with session_id + session data
        const msg: Record<string, unknown> = {
          type: 'CONNECT',
          protocol: OIP_PROTOCOL,
          session_id: sid,
          ...signed,
        };
        if (!isDirect) msg.to = this.address;
        if (this._currentSession) msg.session = { ...this._currentSession };
        ws.send(JSON.stringify(msg));
      };

      ws.onmessage = (evt: { data: unknown }) => this._handleMessage(evt);
      ws.onerror = () => this._handleSocketConnectionLoss(ws);
      ws.onclose = () => this._handleSocketConnectionLoss(ws);
    });
  }

  send(message: Record<string, unknown>): void {
    if (message.type === 'INTERRUPT') {
      this.interrupt();
      return;
    }
    if (message.type === 'APPROVAL_RESPONSE') {
      this.respondToApproval(
        message.approved === true,
        message.scope === 'session' ? 'session' : 'once',
        approvalRejectMode(message.mode),
        typeof message.feedback === 'string' ? message.feedback : undefined,
      );
      return;
    }
    if (message.type === 'PROVIDER_INTERRUPT') {
      // `send()` predates the acknowledged provider-stop API. Keep its
      // fire-and-forget shape for compatibility while preventing a rejected
      // Promise from becoming an unhandled browser error.
      void this.interruptProvider(
        typeof message.invocationId === 'string' ? message.invocationId : '',
      ).catch(() => {});
      return;
    }
    if (message.type === 'PROVIDER_INPUT') {
      void this.sendProviderInput(
        typeof message.invocationId === 'string' ? message.invocationId : '',
        typeof message.text === 'string' ? message.text : '',
      ).catch(() => {});
      return;
    }
    if (message.type === 'ASK_USER_RESPONSE') {
      this._sendAskUserResponse(message);
      return;
    }
    if (message.type === 'ONBOARD_SUBMIT') {
      this._sendOpen(message);
    } else {
      this._sendAuthenticated(message);
    }
    if (
      message.type === 'APPROVAL_RESPONSE' ||
      message.type === 'ONBOARD_SUBMIT'
    ) {
      this._status = 'working';
      this._onMessage?.();
    }
  }

  respondToApproval(
    approved: boolean,
    scope: 'once' | 'session',
    mode: ApprovalRejectMode = 'reject_hard',
    feedback?: string,
  ): void {
    const pending = this._pendingApproval;
    if (!pending || pending.answered) return;
    const rejectionMode = approvalRejectMode(mode);
    const response = {
      type: 'APPROVAL_RESPONSE',
      approved,
      scope,
      ...(!approved && { mode: rejectionMode }),
      ...(!approved && feedback && { feedback }),
    };
    this._sendPendingApproval(pending, response);
  }

  interrupt(): void {
    if (this._interruptSent) return;
    const pending = this._pendingApproval;
    if (pending && !pending.answered) {
      const response = {
        type: 'APPROVAL_RESPONSE',
        approved: false,
        scope: 'once',
        mode: 'reject_hard',
      };
      this._sendPendingApproval(pending, response);
      this._interruptSent = true;
      return;
    }

    this._sendAuthenticated({ type: 'INTERRUPT' });
    this._interruptSent = true;
  }

  /**
   * Ask the Host to stop one native provider run without cancelling the
   * enclosing OIP turn. Resolution means the Host accepted this exact target;
   * the later terminal provider event remains the authoritative stopped state.
   */
  interruptProvider(invocationId: string): Promise<ProviderInterruptAcknowledgement> {
    if (!invocationId || invocationId.length > 512) {
      return Promise.reject(new Error('A valid provider run is required to stop it.'));
    }
    if (this._pendingProviderInterrupt) {
      return Promise.reject(new Error('A provider stop request is already pending.'));
    }
    const invocation = this._chatItems.find(
      (item): item is Extract<ChatItem, { type: 'provider_invocation' }> =>
        item.type === 'provider_invocation' && item.id === invocationId,
    );
    if (!providerStateRevision(invocation?.stateRevision)) {
      return Promise.reject(new Error('The provider state is not ready to stop. Wait for the Work Room to refresh.'));
    }

    const requestId = generateUUID();
    const stateRevision = invocation.stateRevision;
    return new Promise<ProviderInterruptAcknowledgement>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this._pendingProviderInterrupt;
        if (pending?.requestId !== requestId) return;
        this._rejectProviderInterrupt(
          pending,
          new Error('The Host did not confirm the stop request. You can try again.'),
        );
      }, PROVIDER_INTERRUPT_ACK_TIMEOUT_MS);
      const pending: PendingProviderInterrupt = {
        requestId,
        invocationId,
        stateRevision,
        resolve,
        reject,
        timer,
      };
      this._pendingProviderInterrupt = pending;
      try {
        this._sendAuthenticated({
          type: 'PROVIDER_INTERRUPT',
          invocationId,
          requestId,
          stateRevision,
        });
      } catch (cause) {
        this._rejectProviderInterrupt(
          pending,
          cause instanceof Error ? cause : new Error(String(cause)),
        );
      }
    });
  }

  /**
   * Send a message directly to a supported native provider Work Room. The Host
   * either steers a live turn or resumes an owned terminal session without an
   * outer COAI turn. Resolution only confirms that precise Host handoff.
   */
  sendProviderInput(invocationId: string, text: string): Promise<ProviderInputAcknowledgement> {
    const content = text.trim();
    if (!invocationId || invocationId.length > 512 || !content || content.length > 12_000) {
      return Promise.reject(new Error('Enter a provider message up to 12,000 characters.'));
    }
    if (this._pendingProviderInput) {
      return Promise.reject(new Error('A provider message is already being sent.'));
    }
    const invocation = this._chatItems.find(
      (item): item is Extract<ChatItem, { type: 'provider_invocation' }> =>
        item.type === 'provider_invocation' && item.id === invocationId,
    );
    if (
      !invocation
      || !directMessageProviders.has(invocation.provider)
      || !providerStateRevision(invocation.stateRevision)
    ) {
      return Promise.reject(new Error('This provider Work Room is not ready to receive a message.'));
    }
    const requestId = generateUUID();
    const stateRevision = invocation.stateRevision;
    return new Promise<ProviderInputAcknowledgement>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this._pendingProviderInput;
        if (pending?.requestId !== requestId) return;
        this._rejectProviderInput(
          pending,
          new Error('The Host did not confirm the provider message. You can try again.'),
        );
      }, PROVIDER_INPUT_ACK_TIMEOUT_MS);
      const pending: PendingProviderInput = {
        requestId,
        invocationId,
        stateRevision,
        resolve,
        reject,
        timer,
      };
      this._pendingProviderInput = pending;
      try {
        this._sendAuthenticated({
          type: 'PROVIDER_INPUT',
          invocationId,
          requestId,
          stateRevision,
          text: content,
        });
      } catch (cause) {
        this._rejectProviderInput(
          pending,
          cause instanceof Error ? cause : new Error(String(cause)),
        );
      }
    });
  }

  /** Claim the terminal's one Work Room after the browser has onboarded. */
  async attachProviderStation(pairingCode: string): Promise<string> {
    if (!pairingCode || pairingCode.length > 128) throw new Error('Enter the pairing code shown by co claude.');
    const frame = await this._requestSessionFrame(
      { type: 'PROVIDER_STATION_ATTACH', pairingCode },
      ['PROVIDER_STATION_ATTACH_ACK'],
    );
    if (frame.accepted !== true || typeof frame.sessionId !== 'string') {
      throw new Error('The Claude terminal did not accept this pairing code.');
    }
    return frame.sessionId;
  }

  /** Transfer one revision of Claude ownership between terminal and browser. */
  async controlProviderStation(
    sessionId: string, action: 'take' | 'release', stateRevision: number,
  ): Promise<number> {
    if (!sessionId || !providerStateRevision(stateRevision)) throw new Error('The Claude Work Room needs a fresh state.');
    const frame = await this._requestSessionFrame(
      { type: 'PROVIDER_CONTROL', sessionId, action, stateRevision },
      ['PROVIDER_CONTROL_ACK'],
    );
    if (frame.accepted !== true || !providerStateRevision(frame.stateRevision)) {
      throw new Error('Claude changed state before control could transfer. Refresh and try again.');
    }
    return frame.stateRevision;
  }

  /** Commit one provider-native profile for subsequent work after Host acknowledgement. */
  setProviderPermission(
    invocationId: string,
    optionId: string,
    confirmRisk = false,
  ): Promise<ProviderPermissionAcknowledgement> {
    if (this._pendingProviderPermission) {
      return Promise.reject(new Error('A provider permission change is already pending.'));
    }
    const invocation = this._chatItems.find(
      (item): item is Extract<ChatItem, { type: 'provider_invocation' }> =>
        item.type === 'provider_invocation' && item.id === invocationId,
    );
    const option = invocation?.providerPermission?.options.find(item => item.id === optionId);
    if (
      !invocation
      || !providerStateRevision(invocation.stateRevision)
      || !invocation.providerPermission
      || invocation.providerPermission.effectiveRevision !== invocation.stateRevision
      || !option
      || !option.selectable
    ) {
      return Promise.reject(new Error('This provider profile is not available for the current Work Room state.'));
    }
    if (option.risk === 'elevated' && confirmRisk !== true) {
      return Promise.reject(new Error('Confirm the provider Full Access risk before applying it.'));
    }
    const requestId = generateUUID();
    const observedRevision = invocation.stateRevision;
    return new Promise<ProviderPermissionAcknowledgement>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this._pendingProviderPermission;
        if (pending?.requestId !== requestId) return;
        this._rejectProviderPermission(
          pending,
          new Error('The Host did not confirm the provider permission change. Try again.'),
        );
      }, PROVIDER_PERMISSION_ACK_TIMEOUT_MS);
      const pending: PendingProviderPermission = {
        requestId, invocationId, optionId, observedRevision, resolve, reject, timer,
      };
      this._pendingProviderPermission = pending;
      try {
        this._sendAuthenticated({
          type: 'PROVIDER_PERMISSION_CHANGE',
          invocationId,
          requestId,
          stateRevision: observedRevision,
          optionId,
          confirmRisk,
        });
      } catch (cause) {
        this._rejectProviderPermission(
          pending,
          cause instanceof Error ? cause : new Error(String(cause)),
        );
      }
    });
  }

  private _resolveProviderInterrupt(pending: PendingProviderInterrupt): void {
    if (this._pendingProviderInterrupt !== pending) return;
    clearTimeout(pending.timer);
    this._pendingProviderInterrupt = null;
    pending.resolve({
      invocationId: pending.invocationId,
      stateRevision: pending.stateRevision,
    });
    this._onMessage?.();
  }

  private _rejectProviderInterrupt(
    pending: PendingProviderInterrupt,
    error: Error,
  ): void {
    if (this._pendingProviderInterrupt !== pending) return;
    clearTimeout(pending.timer);
    this._pendingProviderInterrupt = null;
    pending.reject(error);
    this._onMessage?.();
  }

  private _resolveProviderInput(pending: PendingProviderInput): void {
    if (this._pendingProviderInput !== pending) return;
    clearTimeout(pending.timer);
    this._pendingProviderInput = null;
    pending.resolve({
      invocationId: pending.invocationId,
      stateRevision: pending.stateRevision,
    });
    this._onMessage?.();
  }

  private _rejectProviderInput(pending: PendingProviderInput, error: Error): void {
    if (this._pendingProviderInput !== pending) return;
    clearTimeout(pending.timer);
    this._pendingProviderInput = null;
    pending.reject(error);
    this._onMessage?.();
  }

  private _resolveProviderPermission(
    pending: PendingProviderPermission,
    stateRevision: number,
  ): void {
    if (this._pendingProviderPermission !== pending) return;
    clearTimeout(pending.timer);
    this._pendingProviderPermission = null;
    pending.resolve({ invocationId: pending.invocationId, stateRevision });
    this._onMessage?.();
  }

  private _rejectProviderPermission(pending: PendingProviderPermission, error: Error): void {
    if (this._pendingProviderPermission !== pending) return;
    clearTimeout(pending.timer);
    this._pendingProviderPermission = null;
    pending.reject(error);
    this._onMessage?.();
  }

  private _sendPendingApproval(
    pending: PendingApproval,
    response: Record<string, unknown>,
  ): void {
    // Name the request this answers (connectonion#1692). With one session open
    // on two devices, an answer that names nothing is refused, and one naming
    // an earlier request is never applied to the request pending now. Hosts
    // before 1.8.8 ignore the field.
    this._sendAuthenticated(
      pending.requestId ? { ...response, request_id: pending.requestId } : response,
    );
    pending.answered = true;
    const item = this._chatItems.find(
      (candidate) => candidate.id === pending.chatItemId
        && candidate.type === 'approval_needed',
    );
    if (item?.type === 'approval_needed') item.answered = true;
    this._status = 'working';
    this._onMessage?.();
  }

  /**
   * Answer the question the Host is waiting on, naming it as `request_id`.
   * A caller-supplied `request_id` wins; otherwise it is the newest unanswered
   * `ask_user`, and its id is sent only if the Host stamped it.
   */
  private _sendAskUserResponse(message: Record<string, unknown>): void {
    const named = typeof message.request_id === 'string' ? message.request_id : undefined;
    let question: Extract<ChatItem, { type: 'ask_user' }> | undefined;
    for (let i = this._chatItems.length - 1; i >= 0; i--) {
      const item = this._chatItems[i];
      if (item.type !== 'ask_user') continue;
      if (named ? item.id === named : !item.answered) {
        question = item;
        break;
      }
    }
    const requestId = named
      ?? (question && this._hostAskUserIds.has(question.id) ? question.id : undefined);
    this._sendAuthenticated(requestId ? { ...message, request_id: requestId } : message);
    if (question) {
      question.answered = true;
      question.answer = String(message.answer || '');
    }
    this._status = 'working';
    this._onMessage?.();
  }

  /**
   * The Host refused an answer this device sent (connectonion#1692): the
   * request was already answered, most likely on another device showing the
   * same session, or the answer named no request while two devices could
   * answer. Nothing was applied. Close the prompt and say it was answered
   * elsewhere; never re-send, because the request it answered is over and
   * re-sending could only hit a request this person has not seen.
   *
   * Not a failed turn: the turn goes on (on the other device), so input,
   * connection and error state are left alone.
   */
  private _handleStaleAnswer(data: Record<string, unknown>): void {
    const requestId = typeof data.request_id === 'string' ? data.request_id : undefined;
    let prompt: ChatItem | undefined;
    for (let i = this._chatItems.length - 1; i >= 0; i--) {
      const item = this._chatItems[i];
      if (item.type !== 'ask_user' && item.type !== 'approval_needed') continue;
      // Without an id, the refused answer is the newest one this device sent.
      if (requestId ? item.id === requestId : item.answered) {
        prompt = item;
        break;
      }
    }
    if (prompt?.type === 'ask_user' || prompt?.type === 'approval_needed') {
      prompt.answered = true;
      prompt.answeredElsewhere = true;
      if (prompt.type === 'ask_user') delete prompt.answer;
    }
    const pending = this._pendingApproval;
    if (pending && prompt && pending.chatItemId === prompt.id) {
      pending.answered = true;
    }
    if (this._chatItems.some((item) => (
      (item.type === 'ask_user' || item.type === 'approval_needed') && !item.answered
    ))) {
      this._status = 'waiting';
    }
    this._onMessage?.();
  }

  /** Change durable Host mode only after one owned acknowledgement. */
  async setSessionMode(mode: Mode): Promise<void> {
    const advertised = this._modeState?.availableModes.find(
      (item) => item.id === mode,
    );
    await this._setModeTransaction(mode, advertised?.id ?? mode);
  }

  private async _setModeTransaction(
    mode: Mode,
    wireMode: string,
  ): Promise<void> {
    try {
      if (!isMode(mode)) {
        throw new Error(`Unsupported mode: ${String(mode)}`);
      }
      if (this._pendingModeChange) {
        throw new Error('A mode change is already pending');
      }

      this._error = null;
      await this._ensureConnected();
      const sessionId = this._currentSession?.session_id;
      if (!sessionId || !this._ws || !this._authenticated) {
        throw new Error('No authenticated session');
      }
      if (!this._modeState) {
        throw new Error('Host does not support acknowledged modes');
      }
      if (!this._modeState.availableModes.some((item) => item.id === mode)) {
        throw new Error(`Mode is not available: ${mode}`);
      }
      if (this._currentSession?.mode === mode) return;

      const requestId = generateUUID();
      const request = { type: 'mode_change', mode: wireMode };
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          const pending = this._pendingModeChange;
          if (pending?.requestId !== requestId) return;
          this._rejectModeChange(
            pending,
            new Error('Mode change timed out'),
          );
        }, MODE_CHANGE_TIMEOUT_MS);
        this._pendingModeChange = {
          requestId,
          sessionId,
          mode,
          resolve,
          reject,
          timer,
        };
        this._onMessage?.();
        try {
          this._sendAuthenticated(request);
        } catch (cause) {
          const error = cause instanceof Error ? cause : new Error(String(cause));
          const pending = this._pendingModeChange;
          if (pending) this._rejectModeChange(pending, error);
        }
      });
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      if (this._error !== error) {
        this._error = error;
        this._onMessage?.();
      }
      throw error;
    }
  }

  private _applyServerMode(mode: Mode, turnsLeft: number | null): boolean {
    const state = validatedModeState(mode, turnsLeft);
    if (!state) return false;
    if (!this._currentSession) this._currentSession = {};
    const changed = this._currentSession.mode !== state.mode
      || (this._currentSession.turns_left ?? null) !== state.turnsLeft;
    this._currentSession.mode = state.mode;
    delete this._currentSession.turns_left;
    if (state.turnsLeft != null) this._currentSession.turns_left = state.turnsLeft;
    return changed;
  }

  private _applyPlanUpdate(sessionId: string, entries: PlanEntry[]): boolean {
    if (sessionId !== this._currentSession?.session_id) return false;
    const current = this._currentSession.plan;
    if (
      current?.length === entries.length
      && current.every((entry, index) => {
        const next = entries[index];
        return entry.content === next.content
          && entry.priority === next.priority
          && entry.status === next.status;
      })
    ) return false;
    this._currentSession = {
      ...this._currentSession,
      plan: entries.map((entry) => ({ ...entry })),
    };
    return true;
  }

  /**
   * Accept a server snapshot without letting an absent or malformed optional
   * plan erase the last valid OIP state during a rolling Host upgrade.
   */
  private _applySessionSnapshot(value: unknown): void {
    const canonical = normalizeSessionState(value);
    if (!canonical) return;
    const raw = value as Record<string, unknown>;
    const snapshot = { ...canonical };
    const sameSession = typeof raw.session_id === 'string'
      && raw.session_id.length > 0
      && raw.session_id === this._currentSession?.session_id;
    const normalized = Object.prototype.hasOwnProperty.call(raw, 'plan')
      ? normalizePlanEntries(raw.plan)
      : null;
    if (normalized) {
      snapshot.plan = normalized;
    } else if (sameSession && this._currentSession?.plan) {
      snapshot.plan = this._currentSession.plan.map((entry) => ({ ...entry }));
    } else {
      delete snapshot.plan;
    }
    this._currentSession = snapshot;
  }

  private _resolveModeChange(
    pending: PendingModeChange,
    turnsLeft: number | null,
  ): void {
    if (this._pendingModeChange !== pending) return;
    clearTimeout(pending.timer);
    this._pendingModeChange = null;
    this._applyServerMode(pending.mode, turnsLeft);
    const advertised = this._modeState?.availableModes.find((item) => item.id === pending.mode);
    if (this._modeState && advertised) {
      this._modeState = {
        ...this._modeState,
        currentModeId: advertised.id,
        turnsLeft,
      };
    }
    this._error = null;
    pending.resolve();
    this._onMessage?.();
  }

  private _rejectModeChange(
    pending: PendingModeChange,
    error: Error,
  ): void {
    if (this._pendingModeChange !== pending) return;
    clearTimeout(pending.timer);
    this._pendingModeChange = null;
    this._error = error;
    pending.reject(error);
    this._onMessage?.();
  }

  reset(): void {
    const resetError = new Error('Connection reset');
    if (this._pendingProviderInterrupt) {
      this._rejectProviderInterrupt(
        this._pendingProviderInterrupt,
        new Error('Connection reset before the stop request was acknowledged.'),
      );
    }
    if (this._pendingProviderInput) {
      this._rejectProviderInput(
        this._pendingProviderInput,
        new Error('Connection reset before the provider message was acknowledged.'),
      );
    }
    if (this._pendingProviderPermission) {
      this._rejectProviderPermission(
        this._pendingProviderPermission,
        new Error('Connection reset before the provider permission change was acknowledged.'),
      );
    }
    this._connectionEpoch += 1;
    this._connecting = null;
    const reject = this._inputReject;
    this._reconnecting = null;
    this._settleReconnectReady(resetError);
    this._closeWs();
    this._currentSession = null;
    this._hasConnected = false;
    this._controlCenterState = null;
    this._controlCenterApp = null;
    this._chatItems = [];
    this._status = 'idle';
    this._connectionState = 'disconnected';
    this._error = null;
    this._pendingApproval = null;
    this._hostAskUserIds.clear();
    this._sessionChangeListener = null;
    this._sessionSyncSupported = false;
    this._rejectSessionRequests(new Error('Conversation reset during Session Sync request'));
    this._settleInput();
    reject?.(resetError);
    this._settleSessionStatusWaiters('not_found');
  }

  resetConversation(): void { this.reset(); }

  async signOnboard(options: { inviteCode?: string; payment?: number }): Promise<Record<string, unknown>> {
    this._signer = await ensureSigner(this._signer, this._keys);
    const payload: Record<string, unknown> = { timestamp: Math.floor(Date.now() / 1000) };
    if (options.inviteCode) payload.invite_code = options.inviteCode;
    if (options.payment) payload.payment = options.payment;
    return { type: 'ONBOARD_SUBMIT', ...await signPayload(this._signer, payload) };
  }

  async checkSessionStatus(sessionId: string): Promise<RemoteSessionStatus> {
    // If we have a live WS, send SESSION_STATUS over it (no new connection needed)
    if (this._authenticated && this._isSocketOpen(this._ws)) {
      return new Promise((resolve) => {
        const existing = this._sessionStatusWaiters.get(sessionId);
        if (existing) {
          existing.resolves.push(resolve);
          return;
        }

        const timer = setTimeout(() => {
          const waiter = this._sessionStatusWaiters.get(sessionId);
          if (!waiter) return;
          this._sessionStatusWaiters.delete(sessionId);
          for (const resolve of waiter.resolves) resolve('not_found');
        }, 5000);
        this._sessionStatusWaiters.set(sessionId, { resolves: [resolve], timer });
        this._ws!.send(JSON.stringify({
          type: 'SESSION_STATUS',
          session: { session_id: sessionId },
        }));
      });
    }

    // No active connection — open a short-lived WS just for the check. That
    // socket has no CONNECT behind it, so the query signs for itself: the Host
    // answers not_found to an unsigned one, whatever the session is doing.
    await this._resolveEndpointOnce();
    const { wsUrl } = this._resolveWsUrl();
    this._signer = await ensureSigner(this._signer, this._keys);
    const payload = {
      type: 'SESSION_STATUS',
      session_id: sessionId,
      to: this.address,
      timestamp: Math.floor(Date.now() / 1000),
      nonce: generateUUID(),
    };
    const query = JSON.stringify({ ...payload, ...await signPayload(this._signer, payload) });

    return new Promise((resolve) => {
      const ws = new this._WS(wsUrl);
      const timeout = setTimeout(() => { ws.close(); resolve('not_found'); }, 5000);
      ws.onopen = () => ws.send(query);
      ws.onmessage = (evt: { data: unknown }) => {
        const data = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data));
        if (data?.type === 'SESSION_STATUS') {
          clearTimeout(timeout);
          ws.close();
          resolve(this._normalizeSessionStatus(data.status));
        }
      };
      ws.onerror = () => { clearTimeout(timeout); ws.close(); resolve('not_found'); };
    });
  }

  /** `done` means the Host still holds the session and no turn is running in it. */
  async checkSession(sessionId?: string): Promise<'running' | 'done' | 'not_found'> {
    const sid = sessionId || this._currentSession?.session_id;
    if (!sid) return 'not_found';
    const status = await this.checkSessionStatus(sid);
    return status === 'connected' ? 'done' : status;
  }

  toString(): string {
    const short = this.address.length > 12 ? this.address.slice(0, 12) + '...' : this.address;
    return `RemoteAgent(${short})`;
  }

  // --- Internal helpers (used by useAgentForHuman) ---

  _addChatItem(event: Partial<ChatItem> & { type: ChatItemType }): void {
    const id = (event as { id?: string }).id || generateUUID();
    const existingIdx = this._chatItems.findIndex(item => item.id === id);
    if (existingIdx !== -1) {
      this._chatItems[existingIdx] = { ...this._chatItems[existingIdx], ...event, id } as ChatItem;
      return;
    }
    this._chatItems.push({ ...event, id } as ChatItem);
  }

  _clearPlaceholder(): void {
    const idx = this._chatItems.findIndex(item => item.id === '__optimistic__');
    if (idx !== -1) this._chatItems.splice(idx, 1);
  }

  // Replace local chat items with server's canonical history, preserving any
  // optimistic items (user prompts + thinking placeholder) the client appended
  // after the last user message the server knows about. Naive
  // [...userItems, ...serverNonUserItems] reorders into [user, user, agent, agent]
  // when the client added an optimistic user before reconnecting.
  private _mergeServerChatItems(value: unknown): void {
    const serverItems = this._preserveNewerProviderStates(
      normalizeChatItems(value).map((item) => (
        item.type === 'provider_invocation'
          ? normalizeProviderInvocationSnapshot(item)
          : item
      )),
    );
    const serverUserCount = serverItems.filter(i => i.type === 'user').length;
    let seen = 0;
    let cutoff = this._chatItems.length;
    for (let i = 0; i < this._chatItems.length; i++) {
      if (this._chatItems[i].type === 'user' && ++seen > serverUserCount) {
        cutoff = i;
        break;
      }
    }
    if (cutoff === this._chatItems.length) {
      // Local history can be SHORTER than the server's (fresh browser, evicted
      // session), so the count check above never fires and a just-sent prompt
      // would be silently dropped. Preserve the tail from the last local user
      // prompt onward unless the server already has that exact prompt last.
      const lastServerUser = [...serverItems].reverse().find(i => i.type === 'user');
      for (let i = this._chatItems.length - 1; i >= 0; i--) {
        const item = this._chatItems[i];
        if (item.type !== 'user') continue;
        if (!lastServerUser || item.content !== lastServerUser.content) cutoff = i;
        break;
      }
    }
    this._chatItems = [...serverItems, ...this._chatItems.slice(cutoff)];
  }

  /**
   * A reconnect snapshot can be older than a provider frame already rendered
   * on this socket. Preserve the versioned local lifecycle instead of using
   * array replacement to revive controls from the stale snapshot.
   */
  private _preserveNewerProviderStates(serverItems: ChatItem[]): ChatItem[] {
    const localByInvocation = new Map(
      this._chatItems.flatMap((item) => (
        item.type === 'provider_invocation' && providerStateRevision(item.stateRevision)
          ? [[item.id, item] as const]
          : []
      )),
    );
    return serverItems.map((item) => {
      if (item.type !== 'provider_invocation') return item;
      const local = localByInvocation.get(item.id);
      if (
        local
        && (
          !providerStateRevision(item.stateRevision)
          || item.stateRevision <= local.stateRevision!
        )
      ) return local;
      return item;
    });
  }

  // --- Private: connection lifecycle ---

  private _ensureConnected(): Promise<void> {
    if (this._hasReadyConnection()) return Promise.resolve();
    if (this._reconnecting) return this._waitForReconnectReady();
    if (this._connecting) return this._connecting;

    const attempt = this._doConnect();
    this._connecting = attempt;
    this._onMessage?.();
    // Clear on settle either way (both branches handled, so this derived promise
    // never surfaces as an unhandled rejection — `attempt` is what callers await).
    const clear = () => { if (this._connecting === attempt) this._connecting = null; };
    attempt.then(clear, () => {
      if (this._connecting !== attempt) return;
      clear();
      this._connectionState = 'disconnected';
      this._onMessage?.();
    });
    return attempt;
  }

  private async _doConnect(): Promise<void> {
    // A socket left over from a failed attempt is dead weight: _authenticated is
    // false, so nothing can use it, and overwriting _ws below would leak it.
    if (this._ws && !this._hasReadyConnection()) this._closeWs();

    this._connectionState = this._hasConnected ? 'reconnecting' : 'connecting';
    this._signer = await ensureSigner(this._signer, this._keys);
    await this._resolveEndpointOnce();

    const { wsUrl, isDirect } = this._resolveWsUrl();
    const ws = new this._WS(wsUrl);
    this._ws = ws;

    // Wait for open
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => {
        this._lastActivityTime = Date.now();
        this._startPingMonitor();
        resolve();
      };
      ws.onerror = (err) => reject(new Error(`WebSocket connection failed: ${String(err)}`));
      ws.onclose = () => {
        reject(new Error('WebSocket closed before opening'));
        this._handleSocketConnectionLoss(ws);
      };
    });

    // Wire up persistent message handler
    ws.onmessage = (evt: { data: unknown }) => this._handleMessage(evt);
    ws.onerror = () => this._handleSocketConnectionLoss(ws);
    ws.onclose = () => this._handleSocketConnectionLoss(ws);

    // Send CONNECT with session (conversation history)
    const payload: Record<string, unknown> = {
      timestamp: Math.floor(Date.now() / 1000),
      nonce: generateUUID(),
      extensions: OIP_REQUESTED_EXTENSIONS,
      ...(this._sessionSyncOnly && { session_sync_only: 1 }),
    };
    payload.to = this.address;
    const signed = await signPayload(this._signer, payload);
    const connectMsg: Record<string, unknown> = {
      type: 'CONNECT',
      protocol: OIP_PROTOCOL,
      ...signed,
    };
    if (!isDirect) connectMsg.to = this.address;
    if (this._currentSession?.session_id) connectMsg.session_id = this._currentSession.session_id;
    if (this._currentSession) connectMsg.session = { ...this._currentSession };
    ws.send(JSON.stringify(connectMsg));

    // Wait for CONNECTED response
    const connected = await new Promise<Record<string, unknown>>((resolve, reject) => {
      this._connectResolve = resolve;
      this._connectReject = reject;
      this._connectTimer = setTimeout(() => {
        this._connectTimer = null;
        if (this._connectResolve) {
          this._connectResolve = null;
          this._connectReject = null;
          reject(new Error('Authentication timed out'));
        }
      }, 30000);
    });

    this._authenticated = true;

    // Update session from server (may include merged data)
    const sid = connected.session_id as string;
    if (sid) {
      if (!this._currentSession) {
        this._currentSession = { session_id: sid };
      } else {
        this._currentSession.session_id = sid;
      }
    }
    if (connected.server_newer && connected.session) {
      this._applySessionSnapshot(connected.session);
    }
    // CONNECTED capability state is authoritative. A server_newer session can
    // still contain the pre-transaction mode, so reapply the advertised value
    // after accepting the durable conversation snapshot.
    if (this._modeState) {
      this._applyServerMode(this._modeState.currentModeId, this._modeState.turnsLeft);
    }
    if (connected.server_newer && connected.chat_items && Array.isArray(connected.chat_items)) {
      this._mergeServerChatItems(connected.chat_items as ChatItem[]);
    }
    this._error = null;
    this._onMessage?.();
  }

  private _handleMessage(evt: { data: unknown }): void {
    const raw = typeof evt.data === 'string' ? evt.data : String(evt.data);
    const data = JSON.parse(raw);

    // Any inbound frame proves the link is alive — reset the liveness clock on EVERY
    // message, not just PING. Otherwise a busy task (streaming tool calls + screenshots)
    // can delay the periodic PING past the 60s threshold and the monitor false-positives
    // a dead connection mid-run, dropping it while data is actively flowing.
    this._lastActivityTime = Date.now();

    // PING/PONG keepalive — PING also covers idle periods with no other traffic.
    if (data?.type === 'PING') {
      this._ws?.send(JSON.stringify({ type: 'PONG' }));
      return;
    }

    // Keepalive and handshake frames do not acknowledge INPUT. Any other Host
    // frame may mean execution has started, including acks handled below with
    // early returns. Once observed, never replay this turn (even on interjection).
    if (data?.type && !['PONG', 'CONNECTED', 'ERROR'].includes(data.type)) {
      this._inputRecoverable = false;
    }

    const sessionRequestId = typeof data?.request_id === 'string'
      ? data.request_id
      : undefined;
    const pendingSessionRequest = sessionRequestId
      ? this._pendingSessionRequests.get(sessionRequestId)
      : undefined;
    if (pendingSessionRequest && data?.type === 'ERROR') {
      clearTimeout(pendingSessionRequest.timer);
      this._pendingSessionRequests.delete(sessionRequestId!);
      pendingSessionRequest.reject(new SessionSyncError(
        typeof data.code === 'string' ? data.code : 'unknown',
        String(data.message || 'Session Sync request failed'),
        data.retryable === true,
        data.data,
      ));
      return;
    }
    if (
      pendingSessionRequest
      && typeof data?.type === 'string'
      && pendingSessionRequest.expectedTypes.has(data.type)
    ) {
      clearTimeout(pendingSessionRequest.timer);
      this._pendingSessionRequests.delete(sessionRequestId!);
      pendingSessionRequest.resolve(data as Record<string, unknown>);
      return;
    }
    if (data?.type === 'SESSION_CHANGED') {
      const changes = this._sessionChangesFromFrame(data as Record<string, unknown>);
      if (changes) this._sessionChangeListener?.(changes);
      return;
    }

    if (data?.type === 'PROVIDER_INTERRUPT_ACK') {
      const pending = this._pendingProviderInterrupt;
      if (
        !pending
        || data.requestId !== pending.requestId
        || data.invocationId !== pending.invocationId
      ) return;
      if (data.accepted === true) {
        if (
          !providerStateRevision(data.stateRevision)
          || data.stateRevision !== pending.stateRevision
        ) {
          this._rejectProviderInterrupt(
            pending,
            new Error('The Host did not prove the stop applies to the current provider state.'),
          );
          return;
        }
        this._resolveProviderInterrupt(pending);
      } else {
        this._rejectProviderInterrupt(pending, providerInterruptError(data.reason));
      }
      return;
    }

    if (data?.type === 'PROVIDER_INPUT_ACK') {
      const pending = this._pendingProviderInput;
      if (
        !pending
        || data.requestId !== pending.requestId
        || data.invocationId !== pending.invocationId
      ) return;
      if (data.accepted === true) {
        if (
          !providerStateRevision(data.stateRevision)
          || data.stateRevision !== pending.stateRevision
        ) {
          this._rejectProviderInput(
            pending,
            new Error('The Host did not prove the message applies to the current provider state.'),
          );
          return;
        }
        this._resolveProviderInput(pending);
      } else {
        this._rejectProviderInput(pending, providerInputError(data.reason));
      }
      return;
    }

    if (data?.type === 'PROVIDER_PERMISSION_ACK') {
      const pending = this._pendingProviderPermission;
      if (
        !pending
        || data.requestId !== pending.requestId
        || data.invocationId !== pending.invocationId
      ) return;
      if (data.accepted !== true) {
        this._rejectProviderPermission(pending, providerPermissionError(data.reason));
        return;
      }
      const invocation = this._chatItems.find(
        (item): item is Extract<ChatItem, { type: 'provider_invocation' }> =>
          item.type === 'provider_invocation' && item.id === pending.invocationId,
      );
      const revision = providerStateRevision(data.stateRevision) ? data.stateRevision : undefined;
      const permission = invocation && revision
        ? normalizeProviderPermissionState(data.providerPermission, invocation.provider, revision)
        : undefined;
      if (
        !invocation
        || revision === undefined
        || revision <= pending.observedRevision
        || !permission
        || permission.activeOptionId !== pending.optionId
      ) {
        this._rejectProviderPermission(
          pending,
          new Error('The Host did not prove the provider permission change applies to a newer state.'),
        );
        return;
      }
      invocation.stateRevision = revision;
      invocation.providerPermission = permission;
      this._resolveProviderPermission(pending, revision);
      return;
    }

    // CONNECTED — resolve ensureConnected() promise
    if (data?.type === 'CONNECTED') {
      if (!supportsOip(data.protocol)) {
        this._rejectUnsupportedProtocol(data.protocol);
        return;
      }
      this._hasConnected = true;
      this._sessionSyncSupported = supportsSessionSync(data.protocol);
      this._modeState = hostSessionModeState(data);
      if (this._modeState) {
        this._applyServerMode(this._modeState.currentModeId, this._modeState.turnsLeft);
      }
      if (this._connectResolve) {
        // Authentication is observable state, so commit it before resolving the
        // connect promise or notifying UI subscribers. A route handoff or an
        // onboarding-success render can synchronously send from that callback.
        this._authenticated = true;
        this._connectionState = 'connected';
        if (this._connectTimer) { clearTimeout(this._connectTimer); this._connectTimer = null; }
        const resolve = this._connectResolve;
        this._connectResolve = null;
        this._connectReject = null;
        resolve(data);
        this._onMessage?.();
        return;
      }

      // CONNECTED during reconnect — update session and UI if server has newer data
      if (data.server_newer && data.session) {
        this._applySessionSnapshot(data.session);
      }
      if (data.server_newer && data.chat_items && Array.isArray(data.chat_items)) {
        this._mergeServerChatItems(data.chat_items as ChatItem[]);
      }
      const reconnectSid = data.session_id as string;
      if (reconnectSid && this._currentSession) {
        this._currentSession.session_id = reconnectSid;
      }
      // Keep the Host's OIP SessionModeState above any stale mode carried by
      // the synchronized session snapshot.
      if (this._modeState) {
        this._applyServerMode(this._modeState.currentModeId, this._modeState.turnsLeft);
      }
      this._authenticated = true;
      this._connectionState = 'connected';
      this._error = null;
      this._settleReconnectReady();
      // An idle/new session has no output left to wait for. Hosts in the rollout
      // have used both "connected" and "idle" for that same state.
      if (
        (data.status as string) === 'connected'
        || (data.status as string) === 'idle'
        || (data.status as string) === 'new'
      ) {
        this._status = 'idle';
        const resolve = this._inputResolve;
        this._settleInput();
        resolve?.({ text: '', done: true });
      }
      // If status is "running", events will stream in via _handleMessage — don't resolve yet
      this._onMessage?.();
      return;
    }

    // Session sync
    if (data?.type === 'session_sync' && data.session) {
      this._applySessionSnapshot(data.session);
    }

    if (data?.type === 'SESSION_STATUS') {
      const sid = typeof data.session_id === 'string' ? data.session_id : '';
      const waiter = sid ? this._sessionStatusWaiters.get(sid) : undefined;
      if (waiter) {
        clearTimeout(waiter.timer);
        this._sessionStatusWaiters.delete(sid);
        const status = this._normalizeSessionStatus(data.status);
        for (const resolve of waiter.resolves) resolve(status);
      }
      return;
    }

    if (data?.type === 'RECONNECTED') {
      // Server confirmed reconnect — events will follow
    }

    if (data?.type === 'SESSION_MERGED' && data.server_newer) {
      // Server had newer session
    }

    const legacyPlan = decodeLegacyPlanUpdate(data);
    if (legacyPlan) {
      if (this._applyPlanUpdate(legacyPlan.sessionId, legacyPlan.entries)) {
        this._onMessage?.();
      }
      return;
    }

    if (data?.type === 'mode_changed') {
      const state = validatedModeState(data.mode, data.turns_left ?? null);
      const advertised = state
        ? this._modeState?.availableModes.find((item) => item.id === state.mode)
        : undefined;
      const pending = this._pendingModeChange;
      const responseSession = typeof data.session_id === 'string'
        ? data.session_id
        : this._currentSession?.session_id;
      if (
        pending
        && state?.mode === pending.mode
        && responseSession === pending.sessionId
      ) {
        if (!advertised) {
          this._rejectModeChange(pending, new Error('Host acknowledged an invalid mode'));
          return;
        }
        this._resolveModeChange(pending, state.turnsLeft);
        return;
      }
      if (state && (!this._modeState || advertised)) {
        if (this._modeState) this._modeState = {
          ...this._modeState,
          currentModeId: state.mode,
          turnsLeft: state.turnsLeft,
        };
        if (this._applyServerMode(state.mode, state.turnsLeft)) this._onMessage?.();
      }
      return;
    }

    // A turn another device started on this conversation (connectonion#1606).
    // The Host streams it to every device that has the conversation open, and
    // sends the prompt first because nobody typed it here: without it this
    // device shows an answer to a question it cannot see.
    if (data?.type === 'user_message' && typeof data.content === 'string') {
      const sid = typeof data.session_id === 'string' ? data.session_id : undefined;
      const current = this._currentSession?.session_id;
      if (sid && current && sid !== current) return;
      this._addChatItem({ type: 'user', content: data.content });
      this._interruptSent = false;
      this._status = 'working';
      this._error = null;
      this._onMessage?.();
      return;
    }

    // Stream events → ChatItem mapping
    if (data?.type === 'llm_call' || data?.type === 'llm_result' ||
        data?.type === 'tool_call' || data?.type === 'tool_result' ||
        data?.type === 'tool_call_update' || data?.type === 'provider_invocation' ||
        data?.type === 'provider_activity' || data?.type === 'provider_artifact' ||
        data?.type === 'provider_message' || data?.type === 'provider_session' ||
        data?.type === 'thinking' || data?.type === 'assistant' ||
        data?.type === 'agent_image' ||
        data?.type === 'intent' || data?.type === 'eval' || data?.type === 'compact' ||
        data?.type === 'tool_blocked' || data?.type === 'files_received') {
      const accepted = mapEventToChatItem(
        this._chatItems,
        data,
        (item) => this._addChatItem(item),
        this._currentSession?.session_id,
      );
      if (accepted) this._clearPlaceholder();
      if (accepted && data.session) {
        this._applySessionSnapshot(data.session);
      }
    }

    // Interactive events
    if (data?.type === 'ask_user') {
      this._status = 'waiting';
      if (typeof data.id === 'string' && data.id) this._hostAskUserIds.add(data.id);
      this._addChatItem({
        type: 'ask_user',
        id: data.id != null ? String(data.id) : undefined,
        text: String(data.text || data.question || ''),
        options: Array.isArray(data.options) ? data.options as string[] : [],
        multi_select: Boolean(data.multi_select),
        ...(typeof data.input_type === 'string' && { input_type: data.input_type }),
        ...(Array.isArray(data.fields) && { fields: data.fields as import('./types').AskUserField[] }),
      });
    }

    if (data?.type === 'approval_needed') {
      const requestId = typeof data.id === 'string' ? data.id : undefined;
      const chatItemId = requestId || generateUUID();
      const providerContext = providerApprovalContext(data);
      const providerApproval = Object.keys(providerContext).length
        ? providerApprovalPresentation(data)
        : undefined;
      this._pendingApproval = {
        chatItemId,
        requestId,
        answered: false,
      };
      this._status = 'waiting';
      this._addChatItem({
        type: 'approval_needed',
        id: chatItemId,
        tool: data.tool as string,
        arguments: data.arguments as Record<string, unknown>,
        ...(data.description && { description: data.description as string }),
        ...(data.batch_remaining && { batch_remaining: data.batch_remaining as Array<{ tool: string; arguments: string }> }),
        ...providerContext,
        ...(providerApproval && { providerApproval }),
      });
    }

    // Onboard flow
    if (data?.type === 'ONBOARD_REQUIRED') {
      // The gate hands this connection to a human (invite code / payment) —
      // stop the 30s auth deadline; CONNECTED after onboard resumes the
      // pending connect promise, and the ping monitor still bounds dead sockets.
      if (this._connectTimer) { clearTimeout(this._connectTimer); this._connectTimer = null; }
      this._status = 'waiting';
      this._addChatItem({
        type: 'onboard_required',
        methods: (data.methods || []) as string[],
        paymentAmount: data.payment_amount as number | undefined,
        // Where to send it. The host publishes this and protocol.md documents
        // it; dropping it made the payment branch of an onboard gate unusable,
        // because a client could ask for money without saying where.
        //
        // @connectonion/react owns the supported browser protocol implementation.
        // Keep this normalization here; the retired standalone TypeScript SDK is
        // not a second source of truth.
        paymentAddress: data.payment_address as string | undefined,
      });
    }

    if (data?.type === 'ONBOARD_SUCCESS') {
      // No retry here: the host finishes the interrupted CONNECT itself and
      // sends CONNECTED, which resumes the original input() — it sends the
      // INPUT exactly once. A blind resend would double-run the prompt.
      this._status = 'working';
      this._addChatItem({
        type: 'onboard_success',
        level: data.level as string,
        message: data.message as string,
      });
    }

    // AGENT_PROFILE — the agent's full self-description, pushed once after CONNECTED.
    // Overwrites rather than merges: this frame is the authenticated source of truth,
    // and a key it omits (no balance on a bring-your-own-key agent) means absent, not
    // "keep whatever /info said". Falls through to the tail flush so subscribers
    // re-render. `online` is true by construction — we are talking to it.
    if (data?.type === 'AGENT_PROFILE') {
      this._profile = {
        ...toAgentInfo(data as AgentInfoSource),
        address: (typeof data.address === 'string' && data.address) || this.address,
        online: true,
      };
    }

    // CONTROL_CENTER_SNAPSHOT — the full page, pushed on connect and after each run.
    // Hosts before 1.9.7rc15 call it DASHBOARD_SNAPSHOT, and later ones send both.
    // Store it and fall through to the tail flush so subscribers re-render.
    // A malformed frame is ignored, not treated as "no page" — clearing here
    // would blank an already-rendered page on one bad push.
    if ((data?.type === 'CONTROL_CENTER_SNAPSHOT' || data?.type === 'DASHBOARD_SNAPSHOT')
        && typeof data.html === 'string') {
      this._controlCenterHtml = data.html;
    }

    if (data?.type === 'CONTROL_CENTER_STATE' && this._authenticated
        && data.session_id === this._currentSession?.session_id) {
      const state = data.state;
      if (state && state.schema === 1 && ['empty','reviewing','approved','blocked','unavailable'].includes(state.status)
          && Array.isArray(state.history) && state.history.length <= 100
          && state.updates && typeof state.updates === 'object'
          && (state.active === null || isControlCenterAppDescriptor(state.active))
          && JSON.stringify(state).length <= 2 * 1024 * 1024) {
        this._controlCenterState = JSON.parse(JSON.stringify(state));
        this._controlCenterApp = this._controlCenterState!.active;
      }
    }

    // A malformed descriptor does not clear the last valid approved revision.
    if (data?.type === 'CONTROL_CENTER_APP' && this._authenticated
        && data.session_id === this._currentSession?.session_id && isControlCenterAppDescriptor(data.app)) {
      this._controlCenterApp = {
        ...data.app,
        review: { ...data.app.review },
        ...(data.app.capabilities ? { capabilities: [...data.app.capabilities] } : {}),
      };
    }

    // OUTPUT — resolve input() promise
    if (data?.type === 'OUTPUT') {
      this._clearPlaceholder();
      this._status = 'idle';
      this._pendingApproval = null;

      if (data.session) {
        this._applySessionSnapshot(data.session);
      }

      if (data.server_newer && data.chat_items && Array.isArray(data.chat_items)) {
        this._mergeServerChatItems(data.chat_items as ChatItem[]);
      }

      const result = data.result || '';
      if (result) {
        const lastAgent = this._chatItems.filter((e): e is ChatItem & { type: 'agent' } => e.type === 'agent').pop();
        if (!lastAgent || lastAgent.content !== result) {
          this._addChatItem({ type: 'agent', content: result });
        }
      }

      // Don't close WS — keep it for next input()
      const resolve = this._inputResolve;
      this._settleInput();
      resolve?.({ text: result, done: true });
    }

    // Host ERROR — reject input() promise, and keep the socket. Relay connection
    // loss is handled separately below because the Host is no longer reachable.
    //
    // A Host ERROR frame is the host answering, not the transport failing. This used to
    // run `_closeWs()` for every one of them, which made a mistyped invite code
    // permanent: the host replies `{"type": "ERROR", "message": "Invalid invite code"}`
    // and deliberately holds the connection open for a second try —
    //
    //   # session.py, ONBOARD_SUBMIT
    //   # Pop the stashed CONNECT only on a successful onboard: a failed one
    //   # (e.g. wrong invite code) keeps it so a retry on the same socket can
    //   # still complete the interrupted CONNECT.
    //
    // — and this side closed it anyway. The retry went into a dead socket, so the
    // button sat on "Checking…" forever with no error, no timeout, and nothing
    // suggesting that reloading was the way out. Codes are hyphenated strings typed
    // by hand on phones; a first-try miss is ordinary, and it cost the whole page.
    //
    // The OUTPUT branch twenty lines above already says "Don't close WS — keep it for
    // next input()". Same handler, same reasoning, and this branch disagreed with it.
    // An ERROR can arrive with a connect in flight rather than an input: a trust
    // denial happens during CONNECT, before there is anything to answer. That
    // case used to fall through here and the connect was left to its own
    // 30-second deadline — by which point "forbidden: no matching allow
    // condition" had been dropped and the caller was told the connection timed
    // out. `default: deny` is what `strict` ships, so that was the first
    // experience of every correctly configured agent meeting a new client. #434.
    if (data?.type === 'ERROR' && data.code === 'STALE_ANSWER') {
      this._handleStaleAnswer(data as Record<string, unknown>);
      return;
    }
    if (data?.type === 'ERROR') {
      const message = String(data.message || data.error || 'Unknown error');
      // Pre-ack Hosts reported a rejected provider stop as a generic ERROR.
      // Preserve a retryable scoped action during a rolling upgrade instead of
      // treating that one failed Stop as a failed enclosing conversation.
      const pendingProviderInterrupt = this._pendingProviderInterrupt;
      if (pendingProviderInterrupt && /provider stop requires/i.test(message)) {
        this._rejectProviderInterrupt(
          pendingProviderInterrupt,
          providerInterruptError('not_active'),
        );
        return;
      }
      const hostDisconnected = /^Agent not connected: \S+; reconnect with a fresh CONNECT$/i.test(message);
      if (
        (hostDisconnected || /authenticate first \(send CONNECT\)|not authenticated \(send CONNECT first\)/i.test(message))
        && this._pendingInputMessage
        && this._inputRecoverable
        && !this._authenticationRecoveryAttempted
      ) {
        this._authenticationRecoveryAttempted = true;
        this._recoverAuthenticationAndRetry(this._pendingInputMessage);
        return;
      }

      if (hostDisconnected) {
        const error = new Error(this._pendingInputMessage
          ? 'Connection lost: Host disconnected. Your input may already have been received. Automatic retry has stopped.'
          : 'Connection lost: Host disconnected.');
        this._error = error;
        this._clearPlaceholder();
        this._pendingApproval = null;
        this._closeWs();
        this._handleConnectionLoss(error);
        return;
      }

      const err = new Error(`Agent error: ${message}`);
      const pendingProfile = this._pendingModeChange;
      if (pendingProfile) this._rejectModeChange(pendingProfile, err);
      const onboarding = this._status === 'waiting';
      this._error = err;
      // ERROR is terminal for the current attempt. Leaving the optimistic
      // thinking item behind makes consumers derive "still loading" forever
      // even though status has returned to idle (the production stuck spinner).
      this._clearPlaceholder();
      // Not while a human is onboarding. ONBOARD_REQUIRED leaves the connect
      // pending on purpose — the host finishes the interrupted CONNECT itself
      // after a good code, so there is no client retry to resolve anything
      // else. A wrong code arrives as ERROR too, and settling here would strand
      // the retry exactly as it did before 0.3.1: "Checking…" forever, reload
      // the only way out. Codes are hyphenated strings typed on phones; a
      // first-try miss is ordinary.
      if (this._connectReject && !onboarding) this._settleConnect(err);
      if (!onboarding) this._status = 'idle';
      const reject = this._inputReject;
      this._settleInput();
      reject?.(err);
    }

    this._onMessage?.();
  }

  /**
   * Settle an in-flight CONNECT and cancel its deadline.
   *
   * Cancelling matters as much as rejecting: an orphaned 30s timer fires long after
   * its own attempt is over and nulls `_connectResolve`/`_connectReject`, which by
   * then may belong to a *newer* attempt — leaving that one unable to resolve when
   * CONNECTED arrives.
   */
  private _settleConnect(err?: Error): void {
    if (this._connectTimer) { clearTimeout(this._connectTimer); this._connectTimer = null; }
    const reject = this._connectReject;
    this._connectResolve = null;
    this._connectReject = null;
    if (err) reject?.(err);
  }

  private _rejectUnsupportedProtocol(received: unknown): void {
    const error = new OipCompatibilityError(received);
    const rejectConnect = this._connectReject;
    const rejectInput = this._inputReject;
    this._connectResolve = null;
    this._connectReject = null;
    this._settleInput();
    this._settleReconnectReady(error);
    this._closeWs();
    this._error = error;
    this._status = 'idle';
    rejectConnect?.(error);
    rejectInput?.(error);
    this._onMessage?.();
  }

  private _handleConnectionLoss(connectionError = new Error('Connection closed before response')): void {
    // Make recovery callable before subscribers render the disconnected UI.
    // Promise rejection handlers clear this on a later microtask, which is too
    // late for an immediate online/visibility event or reconnect click.
    this._reconnecting = null;
    this._settleReconnectReady(connectionError);
    this._ws = null;
    this._authenticated = false;
    this._sessionSyncSupported = false;
    this._sessionChangeListener = null;
    this._rejectSessionRequests(connectionError);
    this._connectionState = 'disconnected';
    this._modeState = null;
    this._stopPingMonitor();
    this._settleSessionStatusWaiters('not_found');

    if (this._pendingProviderInterrupt) {
      this._rejectProviderInterrupt(
        this._pendingProviderInterrupt,
        new Error('Connection closed before the stop request was acknowledged.'),
      );
    }
    if (this._pendingProviderInput) {
      this._rejectProviderInput(
        this._pendingProviderInput,
        new Error('Connection closed before the provider message was acknowledged.'),
      );
    }
    if (this._pendingProviderPermission) {
      this._rejectProviderPermission(
        this._pendingProviderPermission,
        new Error('Connection closed before the provider permission change was acknowledged.'),
      );
    }

    if (this._pendingModeChange) {
      this._rejectModeChange(
        this._pendingModeChange,
        new Error('Connection closed before mode acknowledgement'),
      );
    }

    // Reject pending connect
    if (this._connectReject) {
      this._settleConnect(new Error('Connection lost during authentication'));
      this._onMessage?.();
      return;
    }

    // Reject pending input only if there is one
    if (this._inputReject) {
      this._status = 'idle';
      this._error = connectionError;
      const reject = this._inputReject;
      this._settleInput();
      reject(connectionError);
    }
    this._onMessage?.();
  }

  /**
   * A replaced WebSocket can deliver an already-queued error/close after its
   * successor has authenticated. Only the socket this RemoteAgent still owns
   * may transition the shared session state to disconnected.
   */
  private _handleSocketConnectionLoss(ws: WebSocketLike): void {
    if (this._ws !== ws) return;
    this._handleConnectionLoss();
  }

  private _isSocketOpen(ws: WebSocketLike | null): boolean {
    return !!ws && (ws.readyState === undefined || ws.readyState === WEBSOCKET_OPEN);
  }

  private _hasReadyConnection(): boolean {
    return this._authenticated && this._isSocketOpen(this._ws);
  }

  private async _requestSessionFrame(
    message: Record<string, unknown>,
    expectedTypes: string[],
  ): Promise<Record<string, unknown>> {
    await this._ensureConnected();
    if (!this._sessionSyncSupported) {
      throw new SessionSyncError(
        'unsupported_extension',
        'Host does not support OIP session-sync/0.1',
      );
    }
    const requestId = generateUUID();
    const command = { ...message, request_id: requestId };
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this._pendingSessionRequests.get(requestId);
        if (!pending) return;
        this._pendingSessionRequests.delete(requestId);
        pending.reject(new SessionSyncError(
          'temporarily_unavailable',
          'Session Sync request timed out',
          true,
        ));
      }, SESSION_SYNC_TIMEOUT_MS);
      this._pendingSessionRequests.set(requestId, {
        expectedTypes: new Set(expectedTypes),
        resolve,
        reject,
        timer,
      });
      void this._sendSignedSessionCommand(command).catch((cause) => {
        const pending = this._pendingSessionRequests.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this._pendingSessionRequests.delete(requestId);
        pending.reject(cause instanceof Error ? cause : new Error(String(cause)));
      });
    });
  }

  private async _sendSignedSessionCommand(
    message: Record<string, unknown>,
  ): Promise<void> {
    if (!this._authenticated) throw new Error('Agent connection is not ready');
    this._signer = await ensureSigner(this._signer, this._keys);
    const payload = {
      ...message,
      to: this.address,
      timestamp: Math.floor(Date.now() / 1000),
      nonce: generateUUID(),
    };
    const signed = await signPayload(this._signer, payload);
    this._sendOpen({ ...payload, ...signed });
  }

  private _sessionChangesFromFrame(
    frame: Record<string, unknown>,
  ): SessionChangeSet | null {
    const sessions = Array.isArray(frame.sessions)
      ? frame.sessions.map(sessionSummary)
      : [];
    const removed = frame.removed_session_ids;
    if (
      !Array.isArray(frame.sessions) || sessions.some(item => item === null)
      || !Array.isArray(removed)
      || removed.some(item => typeof item !== 'string' || !item)
      || typeof frame.cursor !== 'string' || !frame.cursor
    ) return null;
    return {
      sessions: sessions as SessionSummary[],
      removedSessionIds: removed as string[],
      cursor: frame.cursor,
    };
  }

  private _rejectSessionRequests(error: Error): void {
    for (const pending of this._pendingSessionRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this._pendingSessionRequests.clear();
  }

  private _sendAuthenticated(message: Record<string, unknown>): void {
    if (!this._authenticated) {
      const error = new Error('Agent connection is not ready');
      this._error = error;
      this._onMessage?.();
      throw error;
    }
    this._sendOpen(message);
  }

  private _sendOpen(message: Record<string, unknown>): void {
    if (!this._isSocketOpen(this._ws)) {
      const error = new Error('Agent connection is not ready');
      this._error = error;
      this._onMessage?.();
      throw error;
    }
    this._ws!.send(JSON.stringify(message));
  }

  private _waitForReconnectReady(): Promise<void> {
    if (this._hasReadyConnection()) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this._reconnectReadyWaiters.push({ resolve, reject });
    });
  }

  private _settleReconnectReady(error?: Error): void {
    const waiters = this._reconnectReadyWaiters.splice(0);
    for (const waiter of waiters) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
  }

  private _settleInput(): void {
    if (this._inputTimer) { clearTimeout(this._inputTimer); this._inputTimer = null; }
    this._pendingInputMessage = null;
    this._inputRecoverable = false;
    this._authenticationRecoveryAttempted = false;
    this._inputResolve = null;
    this._inputReject = null;
  }

  private _recoverAuthenticationAndRetry(message: Record<string, unknown>): void {
    const connectionEpoch = this._connectionEpoch;
    this._closeWs();
    this._error = null;
    this._status = 'working';
    this._onMessage?.();

    void this._ensureConnected().then(() => {
      if (connectionEpoch !== this._connectionEpoch) return;
      this._sendAuthenticated(message);
    }).catch((cause) => {
      if (connectionEpoch !== this._connectionEpoch) return;
      const error = cause instanceof Error ? cause : new Error(String(cause));
      this._error = error;
      this._clearPlaceholder();
      this._status = 'idle';
      const reject = this._inputReject;
      this._settleInput();
      reject?.(error);
      this._onMessage?.();
    });
  }

  private _closeWs(): void {
    this._stopPingMonitor();
    // An intentional close during the handshake must fail that handshake now. The
    // socket's onclose is detached below, so nothing else would ever settle it, and
    // _ensureConnected would keep handing the stale promise to every later caller.
    this._settleConnect(new Error('Connection closed during authentication'));
    this._sessionSyncSupported = false;
    this._sessionChangeListener = null;
    this._rejectSessionRequests(new Error('Connection closed during Session Sync request'));
    if (this._pendingModeChange) {
      this._rejectModeChange(
        this._pendingModeChange,
        new Error('Connection closed before mode acknowledgement'),
      );
    }
    if (this._pendingProviderInterrupt) {
      this._rejectProviderInterrupt(
        this._pendingProviderInterrupt,
        new Error('Connection closed before the stop request was acknowledged.'),
      );
    }
    if (this._pendingProviderInput) {
      this._rejectProviderInput(
        this._pendingProviderInput,
        new Error('Connection closed before the provider message was acknowledged.'),
      );
    }
    if (this._pendingProviderPermission) {
      this._rejectProviderPermission(
        this._pendingProviderPermission,
        new Error('Connection closed before the provider permission change was acknowledged.'),
      );
    }
    if (this._ws) {
      // Prevent close handler from firing during intentional close
      this._ws.onerror = null;
      this._ws.onclose = null;
      this._ws.onmessage = null;
      this._ws.close();
      this._ws = null;
    }
    this._authenticated = false;
    this._modeState = null;
    this._connectionState = 'disconnected';
    this._settleSessionStatusWaiters('not_found');
  }

  private _startPingMonitor(): void {
    this._stopPingMonitor();
    this._pingTimer = setInterval(() => {
      if (Date.now() - this._lastActivityTime > 60000) {
        const ws = this._ws;
        if (ws) {
          this._handleSocketConnectionLoss(ws);
          ws.close();
        }
      }
    }, 10000);
  }

  private _stopPingMonitor(): void {
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
  }

  private _isDirect(): boolean {
    return !!this._directUrl || !!this._resolvedEndpoint;
  }

  private _resolveWsUrl(): { wsUrl: string; isDirect: boolean } {
    if (this._directUrl) {
      const base = this._directUrl.replace(/^https?:\/\//, '');
      const protocol = this._directUrl.startsWith('https') ? 'wss' : 'ws';
      return { wsUrl: `${protocol}://${base}/ws`, isDirect: true };
    }
    if (this._resolvedEndpoint) return { wsUrl: this._resolvedEndpoint.wsUrl, isDirect: true };
    return { wsUrl: `${this._relayUrl}/ws/input`, isDirect: false };
  }

  private async _resolveEndpointOnce(): Promise<void> {
    if (this._endpointResolutionAttempted || this._directUrl) return;
    this._endpointResolutionAttempted = true;
    if (!this.address.startsWith('0x') || this.address.length !== 66) return;
    const resolved = await resolveEndpoint(this.address, this._relayUrl);
    if (resolved) this._resolvedEndpoint = resolved;
  }

  private _normalizeSessionStatus(status: unknown): RemoteSessionStatus {
    return status === 'running' || status === 'connected' ? status : 'not_found';
  }

  private _settleSessionStatusWaiters(status: RemoteSessionStatus): void {
    for (const waiter of this._sessionStatusWaiters.values()) {
      clearTimeout(waiter.timer);
      for (const resolve of waiter.resolves) resolve(status);
    }
    this._sessionStatusWaiters.clear();
  }
}
