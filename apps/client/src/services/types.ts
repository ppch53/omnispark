import type {
  AccessKeyLoginRequest,
  ApiError,
  AppOAuthExchangeRequest,
  AttachmentCompleteRequest,
  AttachmentCompleteResponse,
  AttachmentPresignRequest,
  AttachmentPresignResponse,
  AttachmentReadUrlResponse,
  AuthTokenResponse,
  CreateInviteRequest,
  CreateMemberAccessKeyRequest,
  DeviceCodeDecisionRequest,
  DeviceCodePollRequest,
  DeviceCodePollResponse,
  DeviceCodePreviewRequest,
  DeviceCodePreviewResponse,
  DeviceCodeStartRequest,
  DeviceCodeStartResponse,
  DeviceSessionView,
  InviteView,
  ListProvidersResponse,
  MemberAccessKeyCreatedResponse,
  NormalizedSseEvent,
  OAuthProvider,
  OAuthStartQuery,
  OwnProviderView,
  PromoteSelectionResponse,
  ProviderView,
  ProxyChatRequest,
  SyncPullQuery,
  SyncPullResponse,
  SyncPushRequest,
  SyncPushResponse,
  TestProviderResponse,
  UpsertProviderRequest,
  User,
  WebSearchRequest,
  WebSearchResponse,
  WebSessionResponse,
  WsServerFrame,
  WsTicketResponse,
} from "@omnispark/shared";

export class OmniSparkHttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterSec?: number;
  readonly details?: ApiError["error"]["details"];

  constructor(
    status: number,
    apiError: ApiError["error"],
  ) {
    super(apiError.message);
    this.name = "OmniSparkHttpError";
    this.status = status;
    this.code = apiError.code;
    this.retryable = apiError.retryable ?? false;
    this.retryAfterSec = apiError.retryAfterSec;
    this.details = apiError.details;
  }
}

export interface RealtimeConnectionHandle {
  sendAck: (cursor: number) => void;
  disconnect: () => void;
}

export interface RealtimeCallbacks {
  onFrame: (frame: WsServerFrame) => void;
  onStatusChange?: (status: "connecting" | "connected" | "disconnected" | "revoked") => void;
}

export interface SessionEstablishResult {
  mode: "native_bearer" | "web_cookie";
  user: User;
  deviceId: string;
  expiresAt: number;
  tokens?: AuthTokenResponse;
}

export interface BackupResult {
  key: string;
  snapshotKey: string;
  sizeBytes: number;
  createdAt: number;
}

export interface OmniSparkBackendAdapter {
  readonly isMock: boolean;

  /* Session Generation & In-Flight Abort Lifecycle */
  advanceSessionGeneration(): number;
  getSessionGeneration(): number;

  /* Auth & Sessions */
  getMe(): Promise<SessionEstablishResult | null>;
  buildOAuthStartUrl(provider: OAuthProvider, query: OAuthStartQuery): string;
  exchangeAppOAuth(req: AppOAuthExchangeRequest): Promise<SessionEstablishResult>;
  loginWithAccessKey(req: AccessKeyLoginRequest): Promise<SessionEstablishResult>;
  refreshSession(expectedGen?: number): Promise<SessionEstablishResult>;
  logout(): Promise<void>;
  listDevices(): Promise<DeviceSessionView[]>;
  revokeDevice(deviceId: string): Promise<void>;
  createWsTicket(): Promise<WsTicketResponse>;

  /* 6-Digit Device Pairing */
  startDeviceCode(req: DeviceCodeStartRequest): Promise<DeviceCodeStartResponse>;
  pollDeviceCode(req: DeviceCodePollRequest): Promise<DeviceCodePollResponse>;
  previewDeviceCode(req: DeviceCodePreviewRequest): Promise<DeviceCodePreviewResponse>;
  decideDeviceCode(req: DeviceCodeDecisionRequest): Promise<void>;

  /* Providers */
  listProviders(): Promise<ListProvidersResponse>;
  upsertProvider(req: UpsertProviderRequest): Promise<OwnProviderView>;
  deleteProvider(providerId: string): Promise<void>;
  testProvider(providerId: string): Promise<TestProviderResponse>;

  /* Chat Stream & Single-Step Search */
  streamChat(
    provider: ProviderView,
    req: ProxyChatRequest,
    signal: AbortSignal,
    localDirectCredential?: { apiKey: string; confirmedOrigin: string } | null,
  ): AsyncGenerator<NormalizedSseEvent, void, unknown>;
  searchWeb(req: WebSearchRequest): Promise<WebSearchResponse>;

  /* Sync & 7-Day Selection Promotion */
  syncPull(query: SyncPullQuery): Promise<SyncPullResponse>;
  syncPush(req: SyncPushRequest): Promise<SyncPushResponse>;
  promoteSelection(conversationId: string): Promise<PromoteSelectionResponse>;

  /* R2 Immutable Attachments */
  presignAttachment(req: AttachmentPresignRequest): Promise<AttachmentPresignResponse>;
  uploadStagingBytes(
    uploadUrl: string,
    blob: Blob,
    requiredHeaders: Record<string, string>,
  ): Promise<void>;
  completeAttachment(
    attachmentId: string,
    req: AttachmentCompleteRequest,
  ): Promise<AttachmentCompleteResponse>;
  getAttachmentReadUrl(attachmentId: string): Promise<AttachmentReadUrlResponse>;

  /* Admin */
  listInvites(): Promise<InviteView[]>;
  createInvite(req: CreateInviteRequest): Promise<InviteView>;
  revokeInvite(inviteId: string): Promise<void>;
  listMembers(): Promise<User[]>;
  createMember(req: CreateMemberAccessKeyRequest): Promise<MemberAccessKeyCreatedResponse>;
  rotateMemberKey(userId: string): Promise<MemberAccessKeyCreatedResponse>;
  setMemberDisabled(userId: string, disabled: boolean): Promise<void>;
  triggerBackup(): Promise<BackupResult>;

  /* Realtime WebSocket */
  connectRealtime(callbacks: RealtimeCallbacks): RealtimeConnectionHandle;
}
