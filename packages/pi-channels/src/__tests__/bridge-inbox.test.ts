import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import bridgeInbox from '../bridge-inbox.js';

type Handler = (event: any, ctx?: any) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler>();
  const sendUserMessage = vi.fn();
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    sendUserMessage,
  };
  return { pi, handlers, sendUserMessage };
}

describe('bridge inbox extension', () => {
  let inbox: string;

  beforeEach(() => {
    inbox = mkdtempSync(join(tmpdir(), 'pi-channels-inbox-'));
    vi.stubEnv('PI_CHANNELS_INBOX', inbox);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(inbox, { recursive: true, force: true });
  });

  it('steers a message into the running prompt and marks it delivered once it enters', () => {
    const { pi, handlers, sendUserMessage } = fakePi();
    bridgeInbox(pi as never);
    let idle = false;
    handlers.get('session_start')?.({}, { isIdle: () => idle });
    const image = join(inbox, 'shot.png');
    writeFileSync(image, 'png');
    writeFileSync(
      join(inbox, '0001-msg.json'),
      JSON.stringify({ text: '追加：下午也有', images: [{ path: image, mimeType: 'image/png' }] }),
    );

    vi.advanceTimersByTime(300);
    expect(sendUserMessage).toHaveBeenCalledWith(
      [
        // The local path rides with the image, as in Pi's own attachments, so
        // the model attaches this screenshot rather than an earlier one.
        { type: 'text', text: `<file name="${image}"></file>\n追加：下午也有` },
        { type: 'image', data: Buffer.from('png').toString('base64'), mimeType: 'image/png' },
      ],
      { deliverAs: 'steer' },
    );
    expect(existsSync(join(inbox, '0001-msg.queued'))).toBe(true);

    // Another user message (the original prompt) does not count.
    handlers.get('message_end')?.({ message: { role: 'user', content: '先发截图' } });
    expect(existsSync(join(inbox, '0001-msg.delivered'))).toBe(false);
    handlers.get('message_end')?.({
      message: { role: 'user', content: [{ type: 'text', text: '追加：下午也有' }] },
    });
    expect(existsSync(join(inbox, '0001-msg.delivered'))).toBe(true);
    idle = true;
  });

  it('leaves the file for the bridge while Pi is idle', () => {
    const { pi, handlers, sendUserMessage } = fakePi();
    bridgeInbox(pi as never);
    handlers.get('session_start')?.({}, { isIdle: () => true });
    writeFileSync(join(inbox, '0001-msg.json'), JSON.stringify({ text: '太晚了' }));

    vi.advanceTimersByTime(1000);
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(existsSync(join(inbox, '0001-msg.json'))).toBe(true);
  });

  it('does nothing outside a bridge run', () => {
    vi.stubEnv('PI_CHANNELS_INBOX', '');
    const { pi, handlers } = fakePi();
    bridgeInbox(pi as never);
    expect(handlers.size).toBe(0);
  });
});
