import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ChatBridge } from './bridge.js';
import type { DailyReviewConfig } from './types.js';

const TICK_MS = 20_000;
const DEFAULT_TIME = '20:30';
const DEFAULT_TIME_ZONE = 'Asia/Hong_Kong';
const DEFAULT_MAX_ATTEMPTS = 3;

type SchedulerState = {
  version: 1;
  /** Local date (in the configured zone) whose push already succeeded. */
  lastRunDate: string | undefined;
  /** Local date the current attempt counter belongs to. */
  attemptsDate: string | undefined;
  attempts: number;
  lastError: string | undefined;
  lastRunAt: string | undefined;
};

type SchedulerDeps = {
  config: () => DailyReviewConfig | undefined;
  bridge: () => ChatBridge | null;
  cwd: () => string;
  log: (event: string, data?: Record<string, unknown>) => void;
  /**
   * Registry-backed adapter name -> configured channel type lookup (e.g.
   * "feishuInsurance" -> "feishu"). Scheduled dispatches bypass the registry's
   * incoming wrapper, so they use this to stamp metadata.channelType.
   */
  lookupAdapterType?: (name: string) => string | undefined;
  /** Test seam: override the clock. */
  now?: () => Date;
};

function emptyState(): SchedulerState {
  return {
    version: 1,
    attempts: 0,
    lastRunDate: undefined,
    attemptsDate: undefined,
    lastError: undefined,
    lastRunAt: undefined,
  };
}

function localParts(instant: Date, timeZone: string): { date: string; minutes: number } {
  // Format via en-CA for YYYY-MM-DD; long-form for the zone offset rules.
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(instant);
  const hhmm = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(instant);
  const [rawHours, rawMinutes] = hhmm.split(':');
  const hours = Number.parseInt(rawHours ?? '0', 10) || 0;
  const minutes = Number.parseInt(rawMinutes ?? '0', 10) || 0;
  return { date, minutes: hours * 60 + minutes };
}

function parseScheduledMinutes(time: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(time.trim());
  if (!match) return undefined;
  const hours = Number.parseInt(match[1]!, 10);
  const minutes = Number.parseInt(match[2]!, 10);
  if (hours > 23 || minutes > 59) return undefined;
  return hours * 60 + minutes;
}

export function dailyReviewPrompt(config: DailyReviewConfig, date: string): string {
  const timeZone = config.timeZone ?? DEFAULT_TIME_ZONE;
  return [
    `每日定时总结任务（${config.time ?? DEFAULT_TIME} 自动发起，非用户消息）：`,
    `1. 调用 interpreter_daily_review，参数 date=${date}，timeZone=${timeZone}。`,
    '2. 工具返回 data.userText 时，把 userText 原样作为最终回复，一字不改，不添加称呼、前言或落款。',
    '3. 工具失败或返回 review 状态时，最终回复「今日总结暂不可用，明天会再试。」并停止，不编造内容。',
  ].join('\n');
}

/**
 * Channel-host owned daily review push (customer R9): at the configured local
 * time, dispatch one synthetic bridge turn that renders today+tomorrow via the
 * workflow package's read-only daily-review tool and proactively delivers the
 * text to the bound chat. State persists to disk so a KeepAlive restart never
 * double-sends and a same-day downtime still catches up late; runs missed past
 * midnight are skipped (yesterday's summary is stale, tomorrow's will come).
 */
export class DailyReviewScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private dispatching = false;
  private state: SchedulerState;
  private readonly statePath: string;

  constructor(private readonly deps: SchedulerDeps) {
    this.statePath = join(deps.cwd(), '.pi', 'channel-daily-review.json');
    this.state = this.loadState();
  }

  private loadState(): SchedulerState {
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf-8')) as SchedulerState;
      if (parsed?.version === 1 && typeof parsed.attempts === 'number') return parsed;
    } catch {
      // Missing or corrupt state starts fresh; the date checks prevent duplicates.
    }
    return emptyState();
  }

  private saveState(): void {
    try {
      mkdirSync(dirname(this.statePath), { recursive: true });
      writeFileSync(this.statePath, `${JSON.stringify(this.state, null, 2)}\n`);
    } catch (error) {
      this.deps.log('daily-review-state-write-failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.deps.log('daily-review-scheduler-started', { statePath: this.statePath });
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Visible for tests: one scheduler evaluation. */
  async tick(): Promise<void> {
    if (this.dispatching) return;
    const config = this.deps.config();
    if (!config?.enabled) return;
    const bridge = this.deps.bridge();
    if (!bridge?.isActive()) return;

    const timeZone = config.timeZone ?? DEFAULT_TIME_ZONE;
    const scheduledMinutes = parseScheduledMinutes(config.time ?? DEFAULT_TIME);
    if (scheduledMinutes === undefined) {
      this.deps.log('daily-review-invalid-time', { time: config.time });
      return;
    }
    if (!config.recipient?.trim()) {
      this.deps.log('daily-review-missing-recipient');
      return;
    }

    const now = this.deps.now?.() ?? new Date();
    const local = localParts(now, timeZone);
    if (local.minutes < scheduledMinutes) return; // not due yet today
    if (this.state.lastRunDate === local.date) return; // already delivered today
    if (this.state.attemptsDate !== local.date) {
      this.state.attemptsDate = local.date;
      this.state.attempts = 0;
    }
    const maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (this.state.attempts >= maxAttempts) return; // gave up for today

    this.state.attempts += 1;
    this.saveState();
    this.dispatching = true;
    try {
      const result = await this.dispatch(bridge, config, local.date);
      if (result.ok) {
        this.state.lastRunDate = local.date;
        this.state.lastRunAt = now.toISOString();
        this.state.lastError = undefined;
        this.saveState();
        this.deps.log('daily-review-delivered', { date: local.date });
      } else {
        this.state.lastError = result.error || 'unknown dispatch error';
        this.saveState();
        this.deps.log('daily-review-dispatch-failed', {
          date: local.date,
          attempt: this.state.attempts,
          error: this.state.lastError,
        });
      }
    } finally {
      this.dispatching = false;
    }
  }

  private dispatch(
    bridge: ChatBridge,
    config: DailyReviewConfig,
    date: string,
  ): Promise<{ ok: boolean; error: string | undefined }> {
    const adapter = config.adapter ?? 'feishu';
    const recipient = config.recipient!.trim();
    // Feishu receive-id form "chat_id:oc_..." makes sendText fall through to a
    // proactive im.message.create; metadata.chatId keeps the session file
    // per-chat while metadata.messageId stays absent (no thread reply).
    const sender = recipient;
    const chatId = sender.includes(':') ? (sender.split(':')[1] ?? sender) : sender;
    // This dispatch bypasses the registry's incoming wrapper, so it must stamp
    // metadata.channelType itself from the registry's name -> config.type map.
    // Without it a renamed feishu adapter (e.g. "feishuInsurance") misses both
    // the type and the name checks in channelSessionId, and every scheduled
    // review collapses into one session file keyed by the literal "chat_id"
    // sender prefix. Names without a matching adapter keep the old unstamped
    // behavior; the default "feishu" name is unchanged (the stamped type and
    // the adapter-name branch resolve identically).
    const channelType = this.deps.lookupAdapterType?.(adapter);
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok: boolean, error?: string) => {
        if (settled) return;
        settled = true;
        resolve({ ok, error });
      };
      void bridge
        .handleMessage(
          {
            adapter,
            sender,
            text: dailyReviewPrompt(config, date),
            // "#daily-review" isolates the scheduled turns into their own
            // channel-session lineage instead of continuing the user's chat
            // context; delivery still goes to the chat via the sender id.
            // "scheduled" keeps the bridge's interim progress notice out of
            // a push the customer never asked for.
            metadata: {
              chatId: `${chatId}#daily-review`,
              scheduled: true,
              ...(channelType ? { channelType } : {}),
            },
          },
          {
            onSettled: (result) =>
              finish(
                result.ok,
                result.ok ? undefined : result.error || result.reply || 'dispatch failed',
              ),
          },
        )
        .catch((error: unknown) =>
          finish(false, error instanceof Error ? error.message : String(error)),
        );
    });
  }
}
