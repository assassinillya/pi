import { type ChildProcess, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { copyFile, mkdir, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  basename,
  delimiter,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfigDir } from '@amaster.ai/pi-shared/settings';
import {
  DefaultPackageManager,
  getPackageDir,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { ChannelRegistry } from './registry.js';
import type { BridgeConfig, IncomingAttachment, IncomingMessage } from './types.js';

type BridgeRunResult = {
  ok: boolean;
  response: string;
  error?: string;
};

export type BridgeDispatchResult = {
  ok: boolean;
  reply: string;
  error?: string;
};

type QueuedMessage = {
  id: string;
  message: IncomingMessage;
  onSettled?: (result: BridgeDispatchResult) => void;
};

/**
 * The running prompt's inbox: messages written here while it runs are steered
 * into it by the bridge-inbox extension, which renames each file it saw enter
 * the conversation to `*.delivered`. Anything else is queued again after exit.
 */
type ActiveRun = {
  inbox: string;
  injected: Array<{ file: string; queued: QueuedMessage }>;
};

type SessionState = {
  queue: QueuedMessage[];
  processing: boolean;
  abortController: AbortController | undefined;
  runDone: Promise<void> | undefined;
  run?: ActiveRun | undefined;
};

// The reply waits on turn persistence, so a hung internal API must not hold the channel queue.
const CHANNEL_SESSION_PERSIST_TIMEOUT_MS = 10_000;

const DEFAULTS: Required<BridgeConfig> = {
  enabled: false,
  timeoutMs: 300_000,
  maxQueuePerSender: 5,
  maxConcurrent: 2,
  maxConcurrentPerAdapter: 0,
  model: null as string | null,
  provider: null as string | null,
  piBin: '',
  commands: true,
  persistSessions: true,
  apiBase: '',
  env: {},
  extensions: [],
  progressNoticeMs: 0,
  progressNoticeText: '还在处理，请稍候。',
  injectWhileRunning: true,
};

let idCounter = 0;

export class ChatBridge {
  private config: Required<BridgeConfig>;
  private cwd: string;
  private registry: ChannelRegistry;
  private running = false;
  private activeCount = 0;
  private activeByAdapter = new Map<string, number>();
  private sessions = new Map<string, SessionState>();
  private resets = new Map<string, Promise<void>>();
  private channelSessionGenerations = new Map<string, number>();

  constructor(config: BridgeConfig | undefined, cwd: string, registry: ChannelRegistry) {
    this.config = { ...DEFAULTS, ...(config ?? {}) };
    this.cwd = cwd;
    this.registry = registry;
  }

  start(): void {
    this.running = true;
  }

  stop(): void {
    this.running = false;
    for (const session of this.sessions.values()) {
      session.abortController?.abort();
      for (const queued of session.queue) void cleanupBridgeAttachments(queued.message.attachments);
    }
    this.sessions.clear();
    this.activeCount = 0;
    this.activeByAdapter.clear();
  }

  isActive(): boolean {
    return this.running;
  }

  stats(): { active: boolean; sessions: number; activePrompts: number; queued: number } {
    let queued = 0;
    for (const session of this.sessions.values()) queued += session.queue.length;
    return {
      active: this.running,
      sessions: this.sessions.size,
      activePrompts: this.activeCount,
      queued,
    };
  }

  async handleMessage(
    message: IncomingMessage,
    options: { onSettled?: (result: BridgeDispatchResult) => void } = {},
  ): Promise<void> {
    const settle = (result: BridgeDispatchResult) => {
      try {
        options.onSettled?.(result);
      } catch {
        // A completion callback must never break the dispatch pipeline.
      }
    };
    if (!this.running) {
      await cleanupBridgeAttachments(message.attachments);
      settle({ ok: false, reply: '', error: 'bridge not running' });
      return;
    }
    const text = message.text.trim();
    if (!text && !message.attachments?.some((attachment) => attachment.type === 'image')) {
      await cleanupBridgeAttachments(message.attachments);
      settle({ ok: false, reply: '', error: 'empty message' });
      return;
    }

    const senderKey = channelSessionKey(message);
    const builtInReply = await this.handleBuiltInCommand(message, text);
    if (builtInReply !== null) {
      try {
        await this.registry.send({
          adapter: message.adapter,
          recipient: message.sender,
          text: builtInReply,
          ...(message.metadata ? { metadata: message.metadata } : {}),
        });
        settle({ ok: true, reply: builtInReply });
      } catch (error) {
        settle({ ok: false, reply: builtInReply, error: String(error) });
      } finally {
        await cleanupBridgeAttachments(message.attachments);
      }
      return;
    }

    const session = this.getSession(senderKey);
    if (await this.injectIntoRun(session, message, settle)) return;
    if (session.queue.length >= this.config.maxQueuePerSender) {
      try {
        await this.registry.send({
          adapter: message.adapter,
          recipient: message.sender,
          text: `Queue full (${this.config.maxQueuePerSender} pending). Wait or send /abort.`,
          ...(message.metadata ? { metadata: message.metadata } : {}),
        });
        settle({ ok: false, reply: '', error: 'queue full' });
      } catch (error) {
        settle({ ok: false, reply: '', error: String(error) });
      } finally {
        await cleanupBridgeAttachments(message.attachments);
      }
      return;
    }

    session.queue.push({ id: `msg-${Date.now()}-${++idCounter}`, message, onSettled: settle });
    void persistChannelTurnStarted({
      apiBase: this.config.apiBase,
      enabled: this.config.persistSessions,
      cwd: this.cwd,
      message,
    });
    await this.sendProcessingAck(message);
    void this.processNext(senderKey);
  }

  /**
   * Hand a message to the chat's running prompt instead of queueing a second
   * turn. Only when nothing else is waiting (queue order stays intact) and
   * neither side is a scheduled turn. Returns false to fall back to the queue.
   */
  private async injectIntoRun(
    session: SessionState,
    message: IncomingMessage,
    settle: (result: BridgeDispatchResult) => void,
  ): Promise<boolean> {
    const run = session.run;
    if (!run || session.queue.length > 0 || message.metadata?.scheduled === true) return false;
    const attachments = await persistBridgeImageAttachments(this.cwd, message.attachments);
    if (session.run !== run) return false;
    const queued: QueuedMessage = {
      id: `msg-${Date.now()}-${++idCounter}`,
      message: attachments ? { ...message, attachments } : message,
      onSettled: settle,
    };
    const file = `${String(run.injected.length + 1).padStart(4, '0')}-${queued.id}`;
    // Recorded before the write: if the run ends first, the message is
    // simply queued again because no `.delivered` marker appears.
    run.injected.push({ file, queued });
    try {
      if (session.run !== run) throw new Error('run finished');
      await mkdir(run.inbox, { recursive: true });
      const entry = {
        text: formatInjectedPrompt(message.text),
        images: (attachments ?? [])
          .filter((attachment) => attachment.type === 'image')
          .map((attachment) => ({ path: attachment.path, mimeType: attachment.mimeType })),
      };
      await writeFile(join(run.inbox, `${file}.tmp`), JSON.stringify(entry));
      await rename(join(run.inbox, `${file}.tmp`), join(run.inbox, `${file}.json`));
    } catch {
      // The run will not see it; the post-run sweep queues it as a normal turn.
    }
    if (attachments !== message.attachments) await cleanupBridgeAttachments(message.attachments);
    await this.sendProcessingAck(message);
    return true;
  }

  /** Split a finished run's injections into those it consumed and those to queue again. */
  private async sweepRun(run: ActiveRun | undefined): Promise<{
    delivered: QueuedMessage[];
    undelivered: QueuedMessage[];
  }> {
    if (!run || run.injected.length === 0) return { delivered: [], undelivered: [] };
    const names = new Set(await readdir(run.inbox).catch(() => [] as string[]));
    const delivered: QueuedMessage[] = [];
    const undelivered: QueuedMessage[] = [];
    for (const { file, queued } of run.injected) {
      (names.has(`${file}.delivered`) ? delivered : undelivered).push(queued);
    }
    await rm(run.inbox, { recursive: true, force: true }).catch(() => undefined);
    return { delivered, undelivered };
  }

  private async sendProcessingAck(message: IncomingMessage): Promise<void> {
    if (!shouldSendProcessingAck(message)) return;
    const metadata =
      message.adapter === 'wecom'
        ? {
            ...message.metadata,
            wecomReplyFinish: false,
          }
        : message.metadata;
    await this.registry
      .send({
        adapter: message.adapter,
        recipient: message.sender,
        text: '收到，正在处理...',
        ...(metadata ? { metadata } : {}),
      })
      .catch(() => undefined);
  }

  private getSession(senderKey: string): SessionState {
    let session = this.sessions.get(senderKey);
    if (!session) {
      session = {
        queue: [],
        processing: false,
        abortController: undefined,
        runDone: undefined,
      };
      this.sessions.set(senderKey, session);
    }
    return session;
  }

  private async handleBuiltInCommand(
    message: IncomingMessage,
    text: string,
  ): Promise<string | null> {
    if (!this.config.commands || !text.startsWith('/')) return null;
    const [command] = text.slice(1).trim().split(/\s+/);
    if (!command) return null;
    const senderKey = channelSessionKey(message);

    if (command === 'status') {
      const stats = this.stats();
      return [
        'Channel bridge status',
        `- Active: ${stats.active}`,
        `- Sessions: ${stats.sessions}`,
        `- Active prompts: ${stats.activePrompts}`,
        `- Queued: ${stats.queued}`,
      ].join('\n');
    }

    if (command === 'abort') {
      const session = this.sessions.get(senderKey);
      if (!session?.abortController) return 'Nothing is running right now.';
      session.abortController.abort();
      return 'Aborting current prompt...';
    }

    if (command === 'new') {
      return this.resetSession(message);
    }

    if (command === 'help' || command === 'start') {
      return 'Send a message to talk with pi. Commands: /status, /abort, /new.';
    }

    return null;
  }

  /**
   * Reset one channel conversation. Aborting is asynchronous, and Pi rewrites
   * the whole session file when it saves, so the next generation is only touched after
   * the in-flight child has exited — otherwise that child can recreate the
   * old generation while the new one is created.
   */
  private async resetSession(message: IncomingMessage): Promise<string> {
    const senderKey = channelSessionKey(message);
    const session = this.sessions.get(senderKey);
    const previous = this.resets.get(senderKey);
    const dropped = session?.queue.length ?? 0;
    session?.abortController?.abort();
    // Injections the aborted run never took belong to the old context too.
    session?.run?.injected.splice(0);
    // Rotate before the abort settles: any run spawned from here on uses the
    // new generation, while the aborted child may still finish writing the old
    // one. The old file stays on disk and is never resumed.
    const nextSessionFile = this.rotateChannelSession(message);
    const reset = (async () => {
      await previous?.catch(() => undefined);
      if (session) {
        for (const queued of session.queue) {
          await cleanupBridgeAttachments(queued.message.attachments);
        }
        session.queue.length = 0;
        await session.runDone;
      }
      if (nextSessionFile) await touchSessionFile(nextSessionFile);
    })();
    this.resets.set(senderKey, reset);
    this.sessions.delete(senderKey);
    try {
      await reset;
    } catch {
      console.error('[pi-channels] failed to reset channel session');
      return 'Session reset failed. Please try again.';
    } finally {
      if (this.resets.get(senderKey) === reset) this.resets.delete(senderKey);
    }
    return dropped > 0 ? `Session reset. Dropped ${dropped} queued message(s).` : 'Session reset.';
  }

  /**
   * Per-chat session files rotate on `/new`: `<adapter>-<fingerprint>.jsonl` is
   * generation 0 and `<adapter>-<fingerprint>.<N>.jsonl` the later ones. The
   * highest generation on disk is the live one, so a rotation survives a bridge
   * restart, and the old history stays readable.
   */
  private rotateChannelSession(message: IncomingMessage): string | undefined {
    const sessionId = channelSessionId(message);
    if (!sessionId) return undefined;
    // No session storage yet means no history to clear.
    const sessionDir = join(this.cwd, '.pi', 'channel-sessions');
    if (!existsSync(sessionDir)) return undefined;
    const fileKey = `${message.adapter}:${sessionId}`;
    const fingerprint = channelSessionFingerprint(message.adapter, sessionId);
    const generation =
      this.channelSessionGenerations.get(fileKey) ??
      discoverChannelSessionGeneration(sessionDir, message.adapter, fingerprint);
    this.channelSessionGenerations.set(fileKey, generation + 1);
    return generationSessionFile(this.cwd, message.adapter, fingerprint, generation + 1);
  }

  private channelSessionFilePath(message: IncomingMessage, sessionId: string): string {
    const fileKey = `${message.adapter}:${sessionId}`;
    const fingerprint = channelSessionFingerprint(message.adapter, sessionId);
    let generation = this.channelSessionGenerations.get(fileKey);
    if (generation === undefined) {
      generation = discoverChannelSessionGeneration(
        channelSessionDir(this.cwd),
        message.adapter,
        fingerprint,
      );
      this.channelSessionGenerations.set(fileKey, generation);
    }
    return generationSessionFile(this.cwd, message.adapter, fingerprint, generation);
  }

  private async processNext(senderKey: string): Promise<void> {
    let pendingReset = this.resets.get(senderKey);
    while (pendingReset) {
      await pendingReset.catch(() => undefined);
      pendingReset = this.resets.get(senderKey);
    }
    const session = this.sessions.get(senderKey);
    if (!session || session.processing || session.queue.length === 0) return;
    if (this.activeCount >= this.config.maxConcurrent) return;
    const nextAdapter = session.queue[0]?.message.adapter;
    if (nextAdapter !== undefined && this.adapterAtCapacity(nextAdapter)) return;

    const queued = session.queue.shift();
    if (!queued) return;

    session.processing = true;
    this.activeCount++;
    const runAdapter = queued.message.adapter;
    this.activeByAdapter.set(runAdapter, (this.activeByAdapter.get(runAdapter) ?? 0) + 1);
    const ac = new AbortController();
    session.abortController = ac;
    const adapter = this.registry.getAdapter(queued.message.adapter);
    adapter?.sendTyping?.(queued.message.sender).catch(() => undefined);

    const bridgeModel = this.config.model ?? resolveDefaultBridgeModel();
    const bridgeProvider = this.config.provider ?? resolveDefaultBridgeProvider(bridgeModel);
    const sessionId = channelSessionId(queued.message);
    const promptAttachments = await persistBridgeImageAttachments(
      this.cwd,
      queued.message.attachments,
    );
    const stopProgressNotice = this.startProgressNotice(queued.message);
    const run: ActiveRun | undefined =
      this.config.injectWhileRunning && sessionId && queued.message.metadata?.scheduled !== true
        ? { inbox: join(this.cwd, '.pi', 'channel-inbox', randomUUID()), injected: [] }
        : undefined;
    session.run = run;
    let result: BridgeRunResult;
    try {
      const prompt = runPrompt({
        cwd: this.cwd,
        prompt: queued.message.text,
        ...(promptAttachments ? { attachments: promptAttachments } : {}),
        ...(sessionId
          ? { sessionFile: this.channelSessionFilePath(queued.message, sessionId) }
          : {}),
        ...(run ? { inbox: run.inbox } : {}),
        timeoutMs: this.config.timeoutMs,
        model: bridgeModel,
        provider: bridgeProvider,
        piBin: this.config.piBin,
        signal: ac.signal,
        env: this.config.env,
        extensions: this.config.extensions,
      });
      session.runDone = prompt.then(
        () => undefined,
        () => undefined,
      );
      result = await prompt;
    } finally {
      stopProgressNotice();
      session.run = undefined;
      await cleanupBridgeAttachments(queued.message.attachments);
    }
    const { delivered, undelivered } = await this.sweepRun(run);
    // Messages the run never took go first, ahead of anything queued after them.
    session.queue.unshift(...undelivered);

    const reply = result.ok
      ? result.response
      : result.response || formatBridgeErrorReply(result.error);
    await persistChannelTurn({
      apiBase: this.config.apiBase,
      enabled: this.config.persistSessions,
      cwd: this.cwd,
      message: queued.message,
      reply,
      model: bridgeModel,
      provider: bridgeProvider,
    });
    try {
      await this.registry.send({
        adapter: queued.message.adapter,
        recipient: queued.message.sender,
        text: reply,
        ...(queued.message.metadata ? { metadata: queued.message.metadata } : {}),
      });
      for (const settled of [queued, ...delivered]) {
        settled.onSettled?.({
          ok: result.ok,
          reply,
          ...(result.ok ? {} : { error: result.error }),
        });
      }
    } catch (error) {
      for (const settled of [queued, ...delivered]) {
        settled.onSettled?.({
          ok: false,
          reply,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    session.abortController = undefined;
    session.processing = false;
    this.activeCount--;
    const remaining = (this.activeByAdapter.get(runAdapter) ?? 1) - 1;
    if (remaining > 0) this.activeByAdapter.set(runAdapter, remaining);
    else this.activeByAdapter.delete(runAdapter);
    if (session.queue.length > 0) void this.processNext(senderKey);
    this.drainWaiting();
  }

  /**
   * Feishu has no typing indicator, so a turn that runs for minutes (a median
   * 55 s turn, 3-12 min of preparation research) otherwise shows nothing but
   * the receipt reaction. One interim reply after `progressNoticeMs` tells the
   * customer the request is alive. Returns the canceller for the run's end.
   */
  private startProgressNotice(message: IncomingMessage): () => void {
    const delay = this.config.progressNoticeMs;
    if (!(delay > 0) || message.metadata?.scheduled === true) return () => undefined;
    const text = this.config.progressNoticeText.trim();
    if (!text) return () => undefined;
    const timer = setTimeout(() => {
      void this.registry
        .send({
          adapter: message.adapter,
          recipient: message.sender,
          text,
          ...(message.metadata ? { metadata: message.metadata } : {}),
        })
        .catch(() => undefined);
    }, delay);
    timer.unref?.();
    return () => clearTimeout(timer);
  }

  private adapterAtCapacity(adapter: string): boolean {
    const cap = this.config.maxConcurrentPerAdapter;
    return cap > 0 && (this.activeByAdapter.get(adapter) ?? 0) >= cap;
  }

  private drainWaiting(): void {
    if (this.activeCount >= this.config.maxConcurrent) return;
    for (const [senderKey, session] of this.sessions) {
      const nextAdapter = session.queue[0]?.message.adapter;
      if (nextAdapter !== undefined && this.adapterAtCapacity(nextAdapter)) continue;
      if (!session.processing && session.queue.length > 0) {
        void this.processNext(senderKey);
        if (this.activeCount >= this.config.maxConcurrent) return;
      }
    }
  }
}

function shouldSendProcessingAck(message: IncomingMessage): boolean {
  if (message.adapter === 'wecom') return Boolean(message.metadata?.wecomReplyFrame);
  if (message.adapter === 'dingtalk') return typeof message.metadata?.sessionWebhook === 'string';
  return false;
}

async function persistChannelTurn(input: {
  apiBase: string;
  enabled: boolean;
  cwd: string;
  message: IncomingMessage;
  reply: string;
  model: string | null;
  provider: string | null;
}): Promise<void> {
  if (!input.enabled) return;
  const apiBase = resolvePiAgentApiBase(input.apiBase);
  if (!apiBase) return;
  const sessionId = channelSessionId(input.message);
  if (!sessionId) return;
  const title = channelSessionTitle(input.message, sessionId);
  const body = {
    phase: 'completed',
    sessionId,
    conversationId: sessionId,
    title,
    adapter: input.message.adapter,
    recipient: sessionId,
    userMessage: input.message.text,
    assistantMessage: input.reply,
    createdAt: channelMessageCreatedAt(input.message),
    workspaceDir: process.env.PI_AGENT_WORKSPACE || input.cwd,
    model: modelPayload(input.provider, input.model),
  };
  try {
    const response = await fetch(`${apiBase}/internal/channel-sessions/turn`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pi-agent-internal': 'channel-bridge',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CHANNEL_SESSION_PERSIST_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.warn('[pi-channels] channel_session_persist_failed', {
        status: response.status,
        sessionId,
      });
    }
  } catch (error) {
    console.warn('[pi-channels] channel_session_persist_failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function persistChannelTurnStarted(input: {
  apiBase: string;
  enabled: boolean;
  cwd: string;
  message: IncomingMessage;
}): Promise<void> {
  if (!input.enabled) return;
  const apiBase = resolvePiAgentApiBase(input.apiBase);
  if (!apiBase) return;
  const sessionId = channelSessionId(input.message);
  if (!sessionId) return;
  const title = channelSessionTitle(input.message, sessionId);
  const body = {
    phase: 'started',
    sessionId,
    conversationId: sessionId,
    title,
    adapter: input.message.adapter,
    recipient: sessionId,
    userMessage: input.message.text,
    createdAt: channelMessageCreatedAt(input.message),
    workspaceDir: process.env.PI_AGENT_WORKSPACE || input.cwd,
  };
  try {
    const response = await fetch(`${apiBase}/internal/channel-sessions/turn`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pi-agent-internal': 'channel-bridge',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CHANNEL_SESSION_PERSIST_TIMEOUT_MS),
    });
    if (!response.ok) {
      console.warn('[pi-channels] channel_session_start_failed', {
        status: response.status,
        sessionId,
      });
    }
  } catch (error) {
    console.warn('[pi-channels] channel_session_start_failed', {
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function channelSessionKey(message: IncomingMessage): string {
  return `${message.adapter}:${channelSessionId(message) ?? message.sender}`;
}

function channelSessionId(message: IncomingMessage): string | undefined {
  const metadata = message.metadata ?? {};
  const channelType = typeof metadata.channelType === 'string' ? metadata.channelType : undefined;
  // Type-aware first (several adapters may share the feishu type under
  // different names), with the adapter-name check kept for compatibility.
  if (channelType === 'feishu' || message.adapter === 'feishu') {
    return (
      trimToNull(typeof metadata.chatId === 'string' ? metadata.chatId : undefined) ??
      trimToNull(message.sender.split(':')[0]) ??
      undefined
    );
  }
  return trimToNull(message.sender.split(':')[0]) ?? undefined;
}

function channelSessionTitle(message: IncomingMessage, sessionId: string): string {
  const metadata = message.metadata ?? {};
  const name =
    trimToNull(
      typeof metadata.chatName === 'string'
        ? metadata.chatName
        : typeof metadata.groupName === 'string'
          ? metadata.groupName
          : undefined,
    ) ?? sessionId;
  return `${channelDisplayForMessage(message)} / ${name}`;
}

function channelMessageCreatedAt(message: IncomingMessage): string {
  const createTime = message.metadata?.createTime;
  if (typeof createTime === 'number' && Number.isFinite(createTime)) {
    return new Date(createTime > 10_000_000_000 ? createTime : createTime * 1000).toISOString();
  }
  if (typeof createTime === 'string' && createTime.trim()) {
    const numeric = Number(createTime);
    if (Number.isFinite(numeric)) {
      return new Date(numeric > 10_000_000_000 ? numeric : numeric * 1000).toISOString();
    }
    if (!Number.isNaN(Date.parse(createTime))) {
      return new Date(createTime).toISOString();
    }
  }
  return new Date().toISOString();
}

function adapterDisplayName(adapter: string): string {
  if (adapter === 'feishu') return '飞书';
  if (adapter === 'wecom') return '企微';
  return adapter;
}

/**
 * Channel display for a session title, e.g. `飞书` or `飞书·保险` when the
 * adapter instance carries a label. Branches on the stamped channel TYPE so
 * coexisting adapters of one type stay distinguishable; unknown or missing
 * types fall back to the adapter-name mapping.
 */
function channelDisplayForMessage(message: {
  adapter: string;
  metadata?: Record<string, unknown>;
}): string {
  const metadata = message.metadata ?? {};
  const channelType =
    typeof metadata.channelType === 'string' && metadata.channelType.trim()
      ? metadata.channelType.trim()
      : undefined;
  const display =
    channelType === 'feishu' || channelType === 'wecom'
      ? adapterDisplayName(channelType)
      : adapterDisplayName(message.adapter);
  const label = trimToNull(
    typeof metadata.adapterLabel === 'string' ? metadata.adapterLabel : undefined,
  );
  return label ? `${display}·${label}` : display;
}

function modelPayload(
  provider: string | null,
  model: string | null,
): { provider?: string; model?: string } | undefined {
  const cleanProvider = trimToNull(provider ?? undefined);
  const cleanModel = trimToNull(model ?? undefined);
  if (!cleanProvider && !cleanModel) return undefined;
  return {
    ...(cleanProvider ? { provider: cleanProvider } : {}),
    ...(cleanModel ? { model: cleanModel } : {}),
  };
}

function resolvePiAgentApiBase(configured: string): string | undefined {
  const explicit =
    trimToNull(configured) ??
    trimToNull(process.env.PI_AGENT_API_BASE) ??
    trimToNull(process.env.DESKTOP_API_BASE);
  if (explicit) return explicit.replace(/\/+$/, '');
  const port = trimToNull(process.env.DESKTOP_PORT) ?? trimToNull(process.env.PORT);
  return port ? `http://127.0.0.1:${port}` : undefined;
}

function runPrompt(options: {
  cwd: string;
  prompt: string;
  attachments?: IncomingAttachment[];
  sessionFile?: string;
  timeoutMs: number;
  model: string | null;
  provider: string | null;
  piBin: string;
  env?: Record<string, string>;
  extensions?: string[];
  signal?: AbortSignal;
  inbox?: string;
}): Promise<BridgeRunResult> {
  return new Promise((resolve) => {
    const args = ['-p', '--offline', '--no-extensions'];
    if (options.sessionFile) {
      args.push('--session', options.sessionFile);
    } else {
      args.push('--no-session');
    }
    // Earlier runs' screenshots stay out of each request (see bridge-image-history).
    args.push('-e', resolveBridgeExtensionFile('bridge-image-history.js'));
    if (options.inbox) args.push('-e', resolveBridgeExtensionFile('bridge-inbox.js'));
    const model = options.model ?? resolveDefaultBridgeModel();
    const provider = options.provider ?? resolveDefaultBridgeProvider(model);
    if (shouldAttachBridgeProvider(provider)) {
      args.push('-e', resolveBridgeProviderExtensionPath());
    }
    // The child always runs with `--no-extensions`; the allowlist only adds back
    // the extension sources an operator named explicitly.
    for (const source of normalizeExtensionSources(options.extensions)) {
      args.push('-e', resolveInstalledExtensionSource(source));
    }
    if (provider) args.push('--provider', provider);
    if (model) args.push('--model', model);
    for (const attachment of options.attachments ?? []) {
      if (attachment.type === 'image') args.push(`@${attachment.path}`);
    }
    args.push(formatBridgePrompt(options.prompt));
    let command: string;
    let commandArgs: string[];
    try {
      const resolvedCommand = resolvePiCommand(options.piBin, options.cwd);
      command = resolvedCommand.command;
      commandArgs = [...resolvedCommand.argsPrefix, ...args];
    } catch (error) {
      resolve({
        ok: false,
        response: '',
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    if (process.env.DEBUG?.includes('pi-channels')) {
      console.error('[pi-channels] bridge_run_prompt', {
        cwd: options.cwd,
        command,
        provider,
        model,
        sessionFile: options.sessionFile,
        extensions: normalizeExtensionSources(options.extensions),
        hasAnthropicBaseUrl: Boolean(process.env.ANTHROPIC_BASE_URL),
        hasAnthropicApiKey: Boolean(process.env.ANTHROPIC_API_KEY),
        providerExtension: shouldAttachBridgeProvider(provider)
          ? resolveBridgeProviderExtensionPath()
          : undefined,
      });
    }

    let child: ChildProcess;
    try {
      child = spawn(command, commandArgs, {
        cwd: options.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...(options.env ?? {}),
          ...(options.inbox ? { PI_CHANNELS_INBOX: options.inbox } : {}),
        },
        timeout: options.timeoutMs,
      });
    } catch (error) {
      resolve({
        ok: false,
        response: '',
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const abort = () => child.kill('SIGTERM');
    options.signal?.addEventListener('abort', abort, { once: true });

    child.on('close', (code) => {
      options.signal?.removeEventListener('abort', abort);
      const response = stdout.trim();
      if (options.signal?.aborted) {
        resolve({ ok: false, response: response || '(aborted)', error: 'Aborted' });
      } else if (code === 0) {
        resolve({ ok: true, response: response || '(no output)' });
      } else {
        resolve({ ok: false, response, error: stderr.trim() || `Exit code ${code ?? 1}` });
      }
    });

    child.on('error', (error) => {
      options.signal?.removeEventListener('abort', abort);
      resolve({ ok: false, response: '', error: error.message });
    });
  });
}

function channelSessionDir(cwd: string): string {
  const sessionDir = join(cwd, '.pi', 'channel-sessions');
  if (existsSync(cwd)) mkdirSync(sessionDir, { recursive: true });
  return sessionDir;
}

function channelSessionFingerprint(adapter: string, sessionId: string): string {
  return createHash('sha256').update(`${adapter}:${sessionId}`).digest('hex').slice(0, 24);
}

function generationSessionFile(
  cwd: string,
  adapter: string,
  fingerprint: string,
  generation: number,
): string {
  const name =
    generation === 0
      ? `${adapter}-${fingerprint}.jsonl`
      : `${adapter}-${fingerprint}.${generation}.jsonl`;
  return join(cwd, '.pi', 'channel-sessions', name);
}

/** Touch the new generation so a bridge restart cannot fall back to the old context. */
async function touchSessionFile(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const handle = await open(path, 'a');
  await handle.close();
}

// The active generation is the highest numbered `<adapter>-<fingerprint>.<N>.jsonl`
// file; the un-suffixed file is generation 0.
function discoverChannelSessionGeneration(
  sessionDir: string,
  adapter: string,
  fingerprint: string,
): number {
  let entries: string[];
  try {
    entries = readdirSync(sessionDir);
  } catch {
    return 0;
  }
  const prefix = `${adapter}-${fingerprint}.`;
  let generation = 0;
  for (const entry of entries) {
    if (!entry.startsWith(prefix) || !entry.endsWith('.jsonl')) continue;
    const suffix = entry.slice(prefix.length, entry.length - '.jsonl'.length);
    if (/^\d+$/.test(suffix)) generation = Math.max(generation, Number(suffix));
  }
  return generation;
}

function formatBridgeErrorReply(error: string | undefined): string {
  const message = error?.trim();
  if (!message) return 'Error: unknown';
  if (
    /\b401\b/.test(message) ||
    /invalid x-api-key/i.test(message) ||
    /authentication_error/i.test(message)
  ) {
    return '模型服务认证失败，请检查 API Key 后点击“更新配置”或重启服务。';
  }
  return `Error: ${message}`;
}

function formatBridgePrompt(prompt: string): string {
  return `来自即时通讯的用户消息：\n${prompt}`;
}

function formatInjectedPrompt(prompt: string): string {
  return `来自即时通讯的用户消息（你处理上一条时又发来的，一并处理、合成一条回复）：\n${prompt}`;
}

async function cleanupBridgeAttachments(
  attachments: IncomingAttachment[] | undefined,
): Promise<void> {
  const tempRoot = resolve(tmpdir());
  const tempPrefix = join(tempRoot, 'pi-channels-feishu-image-');
  await Promise.all(
    (attachments ?? [])
      .filter((attachment) => resolve(attachment.path).startsWith(tempPrefix))
      .map((attachment) =>
        rm(dirname(attachment.path), { recursive: true, force: true }).catch(() => undefined),
      ),
  );
}

async function persistBridgeImageAttachments(
  cwd: string,
  attachments: IncomingAttachment[] | undefined,
): Promise<IncomingAttachment[] | undefined> {
  if (!attachments?.some((attachment) => attachment.type === 'image')) return attachments;
  const uploadDir = join(cwd, '.pi', 'uploads');
  try {
    await mkdir(uploadDir, { recursive: true });
    const persisted: IncomingAttachment[] = [];
    for (const attachment of attachments) {
      if (attachment.type !== 'image') {
        persisted.push(attachment);
        continue;
      }
      const extension =
        extname(attachment.path) ||
        (attachment.mimeType?.split('/')[1] ? `.${attachment.mimeType.split('/')[1]}` : '.png');
      const name = `feishu-${Date.now()}-${++idCounter}-${basename(attachment.path) || `image${extension}`}`;
      const path = join(uploadDir, name);
      await copyFile(attachment.path, path);
      persisted.push({ ...attachment, path });
    }
    return persisted;
  } catch {
    return attachments;
  }
}

function resolveDefaultBridgeModel(): string | null {
  return trimToNull(process.env.ANTHROPIC_MODEL) ?? trimToNull(process.env.MODEL) ?? null;
}

function resolveDefaultBridgeProvider(model: string | null): string | null {
  if (!model || model.includes('/')) return null;
  if (process.env.ANTHROPIC_BASE_URL && process.env.ANTHROPIC_API_KEY) {
    return 'anthropic-compatible';
  }
  return null;
}

function shouldAttachBridgeProvider(provider: string | null): boolean {
  return provider === 'anthropic-compatible';
}

/** An extension this package loads into bridge children, next to the compiled bridge. */
function resolveBridgeExtensionFile(file: string): string {
  return join(dirname(fileURLToPath(import.meta.url)), file);
}

function resolveBridgeProviderExtensionPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'bridge-provider.js');
}

export function resolvePiCommand(
  configured: string,
  cwd: string,
  packageDir = getPackageDir(),
): { command: string; argsPrefix: string[] } {
  const explicit = trimToNull(configured) ?? trimToNull(process.env.PI_CHANNELS_PI_BIN);
  if (explicit) {
    if (isAbsolute(explicit)) {
      const command = realpathSync.native(explicit);
      if (isInsideWorkspace(command, cwd)) {
        throw new Error('Channel bridge Pi binary must be outside the workspace.');
      }
      return { command, argsPrefix: [] };
    }
    if (explicit.includes('/') || explicit.includes('\\')) {
      throw new Error(
        'Channel bridge Pi binary must be an absolute path or executable name on PATH.',
      );
    }
    const command = resolvePiBinaryOnPath(explicit, cwd);
    if (command) return { command, argsPrefix: [] };
    throw new Error(`Channel bridge Pi binary "${explicit}" was not found on PATH.`);
  }

  const cliPath = join(packageDir, 'dist', 'cli.js');
  if (existsSync(cliPath)) {
    return {
      command: realpathSync.native(process.execPath),
      argsPrefix: [realpathSync.native(cliPath)],
    };
  }

  const command = resolvePiBinaryOnPath('pi', cwd);
  if (command) return { command, argsPrefix: [] };
  throw new Error(
    `Channel bridge could not find Pi CLI at "${cliPath}" or on PATH; set ` +
      'pi-channels.bridge.piBin or PI_CHANNELS_PI_BIN to an absolute path or executable name on PATH.',
  );
}

function resolvePiBinaryOnPath(name: string, cwd: string): string | null {
  const executableNames =
    process.platform === 'win32' && !name.toLowerCase().endsWith('.exe')
      ? [`${name}.exe`, name]
      : [name];
  for (const rawEntry of (process.env.PATH ?? '').split(delimiter)) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, '$1');
    if (!entry || !isAbsolute(entry)) continue;
    for (const executableName of executableNames) {
      const candidate = join(entry, executableName);
      if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
      const command = realpathSync.native(candidate);
      if (isInsideWorkspace(command, cwd)) continue;
      if (process.platform !== 'win32') {
        try {
          accessSync(command, constants.X_OK);
        } catch {
          continue;
        }
      }
      return command;
    }
  }
  return null;
}

function isInsideWorkspace(command: string, cwd: string): boolean {
  const canonicalCwd = existsSync(cwd) ? realpathSync.native(cwd) : resolve(cwd);
  const pathFromCwd = relative(canonicalCwd, command);
  return (
    pathFromCwd === '' ||
    (pathFromCwd !== '..' && !pathFromCwd.startsWith(`..${sep}`) && !isAbsolute(pathFromCwd))
  );
}

function trimToNull(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Map `npm:`/`git:` sources onto the user-scope install so the offline child can load them.
 * The child runs with `--offline`, and Pi resolves those sources into a temporary install dir;
 * when that dir is missing, offline mode skips the source without an error.
 * Sources that are not installed stay untouched so Pi still reports them normally.
 * Parsing and install paths come from Pi's own package manager so they stay in sync.
 */
function resolveInstalledExtensionSource(source: string): string {
  if (!source.startsWith('npm:') && !source.startsWith('git:')) return source;
  const spec = source.slice(source.indexOf(':') + 1).trim();
  if (!spec) return source;
  try {
    const packageManager = new DefaultPackageManager({
      cwd: process.cwd(),
      agentDir: resolveConfigDir(),
      settingsManager: SettingsManager.inMemory(),
    });
    return packageManager.getInstalledPath(source, 'user') ?? source;
  } catch (error) {
    // Keep the raw source so Pi reports the problem instead of dropping the entry.
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[pi-channels] failed to resolve extension source ${source}: ${message}`);
    return source;
  }
}

/** Bridge extension allowlist: trimmed, de-duplicated, never a CLI flag. */
function normalizeExtensionSources(values: readonly string[] | undefined): string[] {
  const sources: string[] = [];
  const seen = new Set<string>();
  for (const value of values ?? []) {
    const source = trimToNull(typeof value === 'string' ? value : undefined);
    if (!source || source.startsWith('-') || seen.has(source)) continue;
    seen.add(source);
    sources.push(source);
  }
  return sources;
}
