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
  // Past meetings nobody closed pile up unseen (29 of 32 by 2026-12-22): a count
  // every night, the whole list on Sundays, when one reply can settle it.
  const sunday = new Date(`${date}T00:00:00Z`).getUTCDay() === 0;
  const unrecorded = sunday
    ? '今天是周日，再用 work_read（unrecorded: true）列出以前所有还没记结果的会议，每行写日期、活动、客户，没有费用的标「费用未记」，请她一条消息回完：哪些做完了、哪些没谈成、费用多少。一场都没有就不提。'
    : 'work_read 结果里的 unrecorded.total 是以前开完还没记结果的会议数；大于 0 就最后提一句「还有 N 场以前的会没记结果」，不用列出来。';
  return [
    `（${config.time ?? DEFAULT_TIME} 自动发起的晚间盘点，不是客户发来的消息。）`,
    `请做今晚的盘点：用 work_read 读 ${date} 起今天、明天、后天三天的会议表和日历（日历里也有保险日程和客户自己的安排）。`,
    '先一两句总结今天：做了哪些工作、哪单还没记结果或会后统计。',
    '再提示明天和后天：每场的时间、活动、地点或线上；可能卡住的地方点一句（两场挨得太近、来不及赶场、地点没给、会前准备还没做）。',
    'work_read 结果里的 undated 是还没定日期的单子；有的话最后提一句「还有 N 单日期待定」，列出客户或活动名。',
    unrecorded,
    '没有安排就直说没有。按平时给客户写话的规则，字越少越好；读取失败就如实说今晚的盘点没做成。',
  ].join('\n');
}

/**
 * Channel-host owned daily review push (customer R9): at the configured local
 * time, dispatch one turn into the bound chat's main session asking the model
 * to write tonight's review (today, tomorrow, the day after) from the work
 * package's read tools, and proactively deliver its reply to that chat. State persists to disk so a KeepAlive restart never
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
            // The review lands in the customer's main session for this chat
            // (same chatId as her own messages), so she can follow up on it
            // directly — 「明天那个会帮我准备一下」. "scheduled" keeps the
            // bridge's interim progress notice out of a push she never asked for.
            metadata: {
              chatId,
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
