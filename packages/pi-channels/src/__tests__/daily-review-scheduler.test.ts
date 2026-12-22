import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatBridge } from '../bridge.js';
import { DailyReviewScheduler, dailyReviewPrompt } from '../daily-review-scheduler.js';

const temporaryDirectories = new Set<string>();

function tempCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daily-review-'));
  temporaryDirectories.add(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temporaryDirectories) rmSync(dir, { recursive: true, force: true });
  temporaryDirectories.clear();
});

type DispatchedMessage = {
  text: string;
  sender: string;
  metadata: Record<string, unknown> | undefined;
};

function fakeBridge(results: Array<{ ok: boolean; error?: string }>) {
  const dispatched: DispatchedMessage[] = [];
  let active = true;
  const bridge = {
    isActive: () => active,
    setActive: (value: boolean) => {
      active = value;
    },
    async handleMessage(
      message: DispatchedMessage & { adapter: string },
      options: { onSettled?: (r: { ok: boolean; reply: string; error?: string }) => void } = {},
    ) {
      dispatched.push({ text: message.text, sender: message.sender, metadata: message.metadata });
      const result = results[Math.min(dispatched.length - 1, results.length - 1)]!;
      options.onSettled?.({
        ok: result.ok,
        reply: '',
        ...(result.ok ? {} : { error: result.error ?? 'fail' }),
      });
    },
  } as unknown as ChatBridge & { dispatched: DispatchedMessage[]; setActive: (v: boolean) => void };
  (bridge as never as { dispatched: DispatchedMessage[] }).dispatched = dispatched;
  return bridge as ChatBridge & {
    dispatched: DispatchedMessage[];
    setActive: (v: boolean) => void;
  };
}

function hkt(date: string, time: string): Date {
  // Asia/Hong_Kong is UTC+8 all year.
  return new Date(`${date}T${time}:00+08:00`);
}

describe('DailyReviewScheduler', () => {
  it('fires once per day at or after the configured local time', async () => {
    const cwd = tempCwd();
    const bridge = fakeBridge([{ ok: true }]);
    let clock = hkt('2026-09-08', '20:29');
    const scheduler = new DailyReviewScheduler({
      config: () => ({ enabled: true, recipient: 'chat_id:oc_test' }),
      bridge: () => bridge,
      cwd: () => cwd,
      log: () => undefined,
      now: () => clock,
    });

    await scheduler.tick();
    expect(bridge.dispatched.length).toBe(0);

    clock = hkt('2026-09-08', '20:31');
    await scheduler.tick();
    expect(bridge.dispatched.length).toBe(1);
    expect(bridge.dispatched[0]?.sender).toBe('chat_id:oc_test');
    expect(bridge.dispatched[0]?.text).toContain('2026-09-08 起今天');
    expect(bridge.dispatched[0]?.metadata?.chatId).toBe('oc_test');

    await scheduler.tick();
    // same-day duplicate must be suppressed
    expect(bridge.dispatched.length).toBe(1);

    const state = JSON.parse(readFileSync(join(cwd, '.pi', 'channel-daily-review.json'), 'utf-8'));
    expect(state.lastRunDate).toBe('2026-09-08');
  });

  it('catches up a missed same-day run after downtime and skips stale days', async () => {
    const cwd = tempCwd();
    const bridge = fakeBridge([{ ok: true }]);
    let clock = hkt('2026-09-08', '21:10');
    const scheduler = new DailyReviewScheduler({
      config: () => ({ enabled: true, recipient: 'chat_id:oc_test' }),
      bridge: () => bridge,
      cwd: () => cwd,
      log: () => undefined,
      now: () => clock,
    });

    await scheduler.tick();
    // late same-day catch-up must fire
    expect(bridge.dispatched.length).toBe(1);

    const nextDay = new DailyReviewScheduler({
      config: () => ({ enabled: true, recipient: 'chat_id:oc_test' }),
      bridge: () => bridge,
      cwd: () => cwd,
      log: () => undefined,
      now: () => clock,
    });
    clock = hkt('2026-09-09', '09:00');
    await nextDay.tick();
    expect(bridge.dispatched.length).toBe(1);
  });

  it('retries a failed delivery within the attempt budget then gives up for the day', async () => {
    const cwd = tempCwd();
    const bridge = fakeBridge([
      { ok: false, error: 'boom' },
      { ok: false, error: 'boom' },
      { ok: true },
    ]);
    let clock = hkt('2026-09-08', '20:35');
    const scheduler = new DailyReviewScheduler({
      config: () => ({ enabled: true, recipient: 'chat_id:oc_test', maxAttempts: 2 }),
      bridge: () => bridge,
      cwd: () => cwd,
      log: () => undefined,
      now: () => clock,
    });

    await scheduler.tick();
    await scheduler.tick();
    expect(bridge.dispatched.length).toBe(2);

    clock = hkt('2026-09-08', '22:00');
    await scheduler.tick();
    // attempts exhausted: no more pushes today
    expect(bridge.dispatched.length).toBe(2);

    const state = JSON.parse(readFileSync(join(cwd, '.pi', 'channel-daily-review.json'), 'utf-8'));
    expect(state.lastError).toBe('boom');
    expect(state.lastRunDate).toBeUndefined();
  });

  it('does not dispatch when the bridge is inactive or config is disabled', async () => {
    const cwd = tempCwd();
    const bridge = fakeBridge([{ ok: true }]);
    bridge.setActive(false);
    const scheduler = new DailyReviewScheduler({
      config: () => ({ enabled: true, recipient: 'chat_id:oc_test' }),
      bridge: () => bridge,
      cwd: () => cwd,
      log: () => undefined,
      now: () => hkt('2026-09-08', '21:00'),
    });
    await scheduler.tick();
    expect(bridge.dispatched.length).toBe(0);

    bridge.setActive(true);
    const disabled = new DailyReviewScheduler({
      config: () => ({ enabled: false }),
      bridge: () => bridge,
      cwd: () => cwd,
      log: () => undefined,
      now: () => hkt('2026-09-08', '21:00'),
    });
    await disabled.tick();
    expect(bridge.dispatched.length).toBe(0);
  });

  it('asks the model to write the review for today, tomorrow and the day after', () => {
    const prompt = dailyReviewPrompt({ time: '20:30' }, '2026-10-01');
    expect(prompt).toContain('2026-10-01');
    expect(prompt).toContain('work_read');
    expect(prompt).toMatch(/今天[\s\S]*明天[\s\S]*后天/);
    expect(prompt).toContain('不是客户发来的消息');
    // Undated inquiries never show up in a date range; the review must surface them.
    expect(prompt).toContain('undated');
    expect(prompt).toContain('日期待定');
    // The workflow tools are direct tools from process start; the prompt must
    // not steer the model into a manual MCP connect round trip.
    expect(prompt).not.toMatch(/connect|mcp/i);
  });

  it('counts meetings without a result every night and lists them all on Sundays', () => {
    const saturday = dailyReviewPrompt({}, '2026-12-26');
    expect(saturday).toContain('unrecorded.total');
    expect(saturday).not.toContain('unrecorded: true');
    const sunday = dailyReviewPrompt({}, '2026-12-27');
    expect(sunday).toContain('unrecorded: true');
    expect(sunday).toContain('一条消息回完');
    expect(sunday).not.toMatch(/connect|mcp/i);
  });

  it('stamps the configured channel type when dispatching for a renamed adapter', async () => {
    const cwd = tempCwd();
    const bridge = fakeBridge([{ ok: true }]);
    const scheduler = new DailyReviewScheduler({
      config: () => ({
        enabled: true,
        adapter: 'feishuInsurance',
        recipient: 'chat_id:oc_insurance',
      }),
      bridge: () => bridge,
      cwd: () => cwd,
      log: () => undefined,
      now: () => hkt('2026-09-08', '20:31'),
      lookupAdapterType: (name) => (name === 'feishuInsurance' ? 'feishu' : undefined),
    });

    await scheduler.tick();

    expect(bridge.dispatched.length).toBe(1);
    expect(bridge.dispatched[0]?.metadata).toMatchObject({
      channelType: 'feishu',
      chatId: 'oc_insurance',
    });
  });

  it('leaves dispatches unstamped when the adapter name has no configured type', async () => {
    const cwd = tempCwd();
    const bridge = fakeBridge([{ ok: true }]);
    const scheduler = new DailyReviewScheduler({
      config: () => ({ enabled: true, adapter: 'feishuInsurance', recipient: 'chat_id:oc_test' }),
      bridge: () => bridge,
      cwd: () => cwd,
      log: () => undefined,
      now: () => hkt('2026-09-08', '20:31'),
      lookupAdapterType: () => undefined,
    });

    await scheduler.tick();

    expect(bridge.dispatched.length).toBe(1);
    expect(bridge.dispatched[0]?.metadata).toEqual({
      chatId: 'oc_test',
      scheduled: true,
    });
  });
});
