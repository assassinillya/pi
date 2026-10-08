export type AdapterDirection = 'outgoing' | 'incoming' | 'bidirectional';

export type ChannelPayloadMode = 'envelope' | 'raw';

export type ChannelMessage = {
  adapter: string;
  recipient: string;
  text?: string;
  source?: string;
  metadata?: Record<string, unknown>;
  payloadMode?: ChannelPayloadMode;
  rawBody?: unknown;
  webhook?: {
    method?: string;
    contentType?: string;
  };
};

export type IncomingAttachment = {
  type: 'image' | 'document' | 'audio' | 'file';
  path: string;
  filename?: string;
  mimeType?: string;
  size?: number;
};

export type IncomingMessage = {
  adapter: string;
  sender: string;
  text: string;
  attachments?: IncomingAttachment[];
  metadata?: Record<string, unknown>;
};

export type OnIncomingMessage = (message: IncomingMessage) => void | Promise<void>;

export type ChannelAdapter = {
  direction: AdapterDirection;
  send?(message: ChannelMessage, signal?: AbortSignal): Promise<void>;
  start?(onMessage: OnIncomingMessage): Promise<void>;
  stop?(): Promise<void>;
  sendTyping?(recipient: string): Promise<void>;
};

export type AdapterConfig = {
  type: string;
  /**
   * Human-readable label for this adapter instance (e.g. 「会议」/「保险」).
   * Several adapters may share one `type` under different config keys; the
   * label lets users tell them apart (shown in host session titles).
   */
  label?: string;
  [key: string]: unknown;
};

export type HttpIncomingConfig = {
  enabled?: boolean;
  host?: string;
  port?: number;
  path?: string;
};

export type FeishuAdapterConfig = AdapterConfig & {
  type: 'feishu';
  appId?: string;
  appSecret?: string;
  /**
   * Human-readable label for this bot instance, stamped into incoming
   * `metadata.adapterLabel` and shown in host session titles (e.g. 「会议」).
   */
  label?: string;
  /**
   * Event transport. Defaults to websocket. Set "off" for outgoing-only use,
   * or "http" when the deployment already exposes an event callback endpoint.
   */
  eventMode?: 'websocket' | 'http' | 'off';
  appType?: 'self_build' | 'selfBuild' | 'SelfBuild' | 'isv' | 'ISV';
  domain?: 'feishu' | 'lark' | string;
  verificationToken?: string;
  encryptKey?: string;
  botOpenId?: string;
  receiveIdType?: 'chat_id' | 'open_id' | 'user_id' | 'union_id' | 'email';
  respondToMentionsOnly?: boolean;
  respondToMentionAll?: boolean;
  replyInThread?: boolean;
  /** Defaults to Markdown post/md messages, with readable text fallback on rejection. */
  renderMode?: 'markdown' | 'text';
  ackReactionEmoji?: string | false;
  allowedChatIds?: string[];
  allowedSenderIds?: string[];
  dmMode?: 'open' | 'allowlist' | 'pair' | 'disabled';
  dmAllowlist?: string[];
  loggerLevel?: 'error' | 'warn' | 'info' | 'debug' | 'trace';
  handshakeTimeoutMs?: number;
  wsPingTimeoutSeconds?: number;
  incoming?: HttpIncomingConfig;
};

export type WeComAdapterConfig = AdapterConfig & {
  type: 'wecom';
  botId?: string;
  secret?: string;
  eventMode?: 'websocket' | 'off';
  timeoutMs?: number;
  reconnectInterval?: number;
  maxReconnectAttempts?: number;
  maxAuthFailureAttempts?: number;
  heartbeatInterval?: number;
  wsUrl?: string;
  respondToMentionsOnly?: boolean;
  allowedChatIds?: string[];
  allowedSenderIds?: string[];
};

export type DingTalkAdapterConfig = AdapterConfig & {
  type: 'dingtalk';
  clientId?: string;
  clientSecret?: string;
  robotCode?: string;
  eventMode?: 'stream' | 'off';
  respondToMentionsOnly?: boolean;
  allowedConversationIds?: string[];
  allowedSenderIds?: string[];
  keepAlive?: boolean;
  debug?: boolean;
  ua?: string;
  openApiBaseUrl?: string;
  tokenUrl?: string;
};

export type WebhookAdapterConfig = AdapterConfig & {
  type: 'webhook';
  method?: string;
  contentType?: string;
  payloadMode?: ChannelPayloadMode;
  secret?: string;
  headers?: Record<string, string>;
};

export type BridgeConfig = {
  enabled?: boolean;
  timeoutMs?: number;
  maxQueuePerSender?: number;
  maxConcurrent?: number;
  /**
   * Cap on prompts running at once for one adapter (0 = no cap beyond
   * maxConcurrent). 1 lets two bots run side by side while each bot's own
   * turns stay serial, so one bot's business tools never write the same
   * documents from two processes at once.
   */
  maxConcurrentPerAdapter?: number;
  model?: string | null;
  provider?: string | null;
  piBin?: string;
  commands?: boolean;
  persistSessions?: boolean;
  apiBase?: string;
  env?: Record<string, string>;
  /** Extension sources (`-e`) the bridge child session may load. Empty/omitted keeps the child extension-free. */
  extensions?: string[];
  /**
   * Send one interim reply when a prompt is still running after this many
   * milliseconds, so a chat that only shows the receipt reaction learns the
   * request is alive. 0 (default) disables it. Scheduled turns never get it.
   */
  progressNoticeMs?: number;
  /** Text of the interim reply; defaults to a short Chinese "still working" line. */
  progressNoticeText?: string;
  /**
   * A message that arrives while the same chat's prompt is still running joins
   * that run (Pi steering) instead of waiting for a second turn, so a customer
   * who sends a screenshot and then a remark gets one answer that saw both.
   * On by default; scheduled turns never take or receive injections.
   */
  injectWhileRunning?: boolean;
};

export type ChannelRouteConfig = {
  adapter: string;
  recipient: string;
  name?: string;
  capture?: boolean;
};

export type ChannelConfig = {
  adapters?: Record<string, AdapterConfig>;
  routes?: Record<string, ChannelRouteConfig>;
  bridge?: BridgeConfig;
  dailyReview?: DailyReviewConfig;
};

export type SendResult = {
  ok: boolean;
  error?: string;
  errorCategory?: import('@amaster.ai/pi-shared').ErrorCategory;
  httpStatus?: number;
};

/**
 * R9 daily review push, owned by the channel host: schedule a proactive
 * "today + tomorrow" summary into a bound chat every day. The content itself
 * comes from the workflow package's read-only daily-review tool; this config
 * only owns timing, delivery, and the missed-run policy.
 */
export type DailyReviewConfig = {
  enabled?: boolean;
  /** Local wall-clock "HH:MM" in `timeZone`. Default "20:30". */
  time?: string;
  /** IANA zone for the schedule. Default "Asia/Hong_Kong". */
  timeZone?: string;
  /** Adapter name for the proactive push. Default "feishu". */
  adapter?: string;
  /**
   * Push recipient, adapter-specific (Feishu: the chat id, e.g. the p2p chat
   * with the user). Required when enabled.
   */
  recipient?: string;
  /** Max delivery attempts per day before giving up until tomorrow. Default 3. */
  maxAttempts?: number;
};
