import { describe, expect, it } from 'vitest';
import bridgeImageHistory, { pruneEarlierImages } from '../bridge-image-history.js';

type Handler = (event: any, ctx?: any) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler>();
  const pi = { on: (name: string, handler: Handler) => handlers.set(name, handler) };
  return { pi, handlers };
}

const image = (data: string) => ({ type: 'image', data, mimeType: 'image/png' });
const text = (value: string) => ({ type: 'text', text: value });

describe('bridge image history extension', () => {
  it("keeps the current run's screenshots and replaces earlier runs' with a note", () => {
    const { pi, handlers } = fakePi();
    bridgeImageHistory(pi as never);
    const earlier = {
      role: 'user',
      content: [text('<file name="/u/a"></file> 旧截图'), image('AAA')],
      timestamp: 100,
    };
    const earlierRead = { role: 'toolResult', content: [image('BBB')], timestamp: 110 };
    const reply = { role: 'assistant', content: [text('记下了')], timestamp: 120 };
    const current = {
      role: 'user',
      content: [text('<file name="/u/b"></file> 新截图'), image('CCC')],
      timestamp: 200,
    };

    handlers.get('agent_start')?.({});
    const first = handlers.get('context')?.({
      messages: [earlier, earlierRead, reply, current],
    }) as {
      messages: any[];
    };

    expect(first.messages[0].content).toEqual([
      text('<file name="/u/a"></file> 旧截图'),
      expect.objectContaining({ type: 'text' }),
    ]);
    expect(first.messages[0].content[1].text).toContain('read');
    expect(first.messages[1].content[0].type).toBe('text');
    expect(first.messages[3].content[1]).toEqual(image('CCC'));
    // The session's own copy is untouched.
    expect(earlier.content[1]).toEqual(image('AAA'));

    // A screenshot steered in later in the same run is kept too.
    const steered = { role: 'user', content: [image('DDD')], timestamp: 250 };
    const second = handlers.get('context')?.({
      messages: [earlier, earlierRead, reply, current, steered],
    }) as {
      messages: any[];
    };
    expect(second.messages[3].content[1]).toEqual(image('CCC'));
    expect(second.messages[4].content[0]).toEqual(image('DDD'));
  });

  it('leaves a conversation without earlier images alone', () => {
    const messages = [{ role: 'user', content: [text('hi'), image('A')], timestamp: 5 }];
    expect(pruneEarlierImages(messages, 5)).toBe(messages);
    expect(pruneEarlierImages(messages, undefined)).toBe(messages);
  });
});
