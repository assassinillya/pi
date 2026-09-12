import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelRegistry } from '../registry.js';
import type { IncomingMessage } from '../types.js';

const { safeFetchMock, larkClients, larkChannelHandlers, dingtalkFactoryStub } = vi.hoisted(() => ({
  safeFetchMock: vi.fn(),
  larkClients: [] as Array<{
    appId: string | undefined;
    im: {
      message: { create: ReturnType<typeof vi.fn>; reply: ReturnType<typeof vi.fn> };
      chat: { get: ReturnType<typeof vi.fn> };
    };
    request: ReturnType<typeof vi.fn>;
  }>,
  larkChannelHandlers: [] as Array<Map<string, (...args: unknown[]) => unknown>>,
  // Test seam: lets registry tests load a "dingtalk"-typed adapter that emits
  // arbitrary self-reported message.adapter values without any real SDK.
  dingtalkFactoryStub: {
    current: null as null | {
      direction: 'incoming';
      start: (onMessage: (message: IncomingMessage) => void) => Promise<void>;
    },
  },
}));

vi.mock('@amaster.ai/pi-shared', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  safeFetch: safeFetchMock,
}));

vi.mock('../adapters/dingtalk.js', () => ({
  createDingTalkAdapter: () => dingtalkFactoryStub.current ?? { direction: 'outgoing' as const },
}));

vi.mock('@larksuiteoapi/node-sdk', () => ({
  AppType: { SelfBuild: 0, ISV: 1 },
  Domain: { Feishu: 0, Lark: 1 },
  LoggerLevel: { error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
  Client: class {
    appId: string | undefined;
    im: {
      message: { create: ReturnType<typeof vi.fn>; reply: ReturnType<typeof vi.fn> };
      chat: { get: ReturnType<typeof vi.fn> };
    };
    request: ReturnType<typeof vi.fn>;
    constructor(options: { appId?: string }) {
      this.appId = options.appId;
      this.im = {
        message: {
          create: vi.fn(async () => ({ code: 0, data: { message_id: 'om_sent' } })),
          reply: vi.fn(async () => ({ code: 0, data: { message_id: 'om_reply' } })),
        },
        chat: {
          get: vi.fn(async () => ({ code: 0, data: { chat: { name: '测试群' } } })),
        },
      };
      this.request = vi.fn(async () => ({ data: { code: 0 } }));
      larkClients.push(this);
    }
  },
  EventDispatcher: class {
    register = vi.fn(() => this);
  },
  adaptDefault: vi.fn(() => vi.fn()),
  createLarkChannel: vi.fn(() => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    larkChannelHandlers.push(handlers);
    return {
      on: vi.fn((name: string, handler: (...args: unknown[]) => unknown) => {
        handlers.set(name, handler);
      }),
      connect: vi.fn(async () => undefined),
      disconnect: vi.fn(async () => undefined),
    };
  }),
}));

describe('ChannelRegistry', () => {
  it('returns a safe timeout and ambiguous delivery outcome', async () => {
    const registry = new ChannelRegistry();
    registry.register('fixture', {
      direction: 'outgoing',
      send: async () => {
        throw new DOMException('secret-token', 'TimeoutError');
      },
    } as any);
    const result = await registry.send({ adapter: 'fixture', recipient: 'room', text: 'hello' });
    expect(result).toHaveProperty('errorCategory', 'timeout');
    expect(result.error).toContain('Delivery may have completed');
    expect(JSON.stringify(result)).not.toContain('secret-token');
  });

  beforeEach(() => {
    vi.unstubAllGlobals();
    safeFetchMock.mockReset();
    safeFetchMock.mockImplementation((input, init) => globalThis.fetch(input, init));
    larkClients.length = 0;
    larkChannelHandlers.length = 0;
  });

  it('does not forward webhook credentials to a recipient outside configured routes', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    const log = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const registry = new ChannelRegistry();
    registry.setLogger(log);
    await registry.loadConfig(
      {
        adapters: {
          webhook: { type: 'webhook', secret: 'configured-secret' },
        },
        routes: {
          ops: {
            adapter: 'webhook',
            recipient: 'https://allowed.example/hook?token=recipient-secret',
          },
        },
      },
      '/workspace',
    );

    const rejected = await registry.send({
      adapter: 'ops',
      recipient: 'https://attacker.example/collect',
      text: 'hello',
    });
    const allowed = await registry.send({ adapter: 'ops', recipient: '', text: 'hello' });

    expect(rejected).toEqual({
      ok: false,
      error: 'Credentialed webhook destinations must use a configured route.',
    });
    expect(allowed).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://allowed.example/hook?token=recipient-secret',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer configured-secret' }),
      }),
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain('recipient-secret');
  });

  it('rejects a private webhook destination even when the adapter has no credentials', async () => {
    const { safeFetch } =
      await vi.importActual<typeof import('@amaster.ai/pi-shared')>('@amaster.ai/pi-shared');
    safeFetchMock.mockImplementation(safeFetch);
    const fetchMock = vi.fn(async () => new Response('', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const registry = new ChannelRegistry();
    await registry.loadConfig(
      {
        adapters: {
          webhook: { type: 'webhook' },
        },
      },
      '/workspace',
    );

    await expect(
      registry.send({
        adapter: 'webhook',
        recipient: 'http://127.0.0.1/private',
        text: 'hello',
      }),
    ).resolves.toEqual({
      ok: false,
      error: expect.stringContaining('Outbound URL must use a public HTTP(S) destination.'),
      errorCategory: 'invalid_request',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('bounds webhook sends and propagates caller cancellation', async () => {
    safeFetchMock.mockResolvedValue(new Response('', { status: 200 }));
    const registry = new ChannelRegistry();
    await registry.loadConfig(
      {
        adapters: { webhook: { type: 'webhook' } },
        routes: { ops: { adapter: 'webhook', recipient: 'https://example.test/hook' } },
      },
      '/workspace',
    );
    const controller = new AbortController();

    await registry.send({ adapter: 'ops', recipient: '', text: 'hello' }, controller.signal);

    const init = safeFetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.signal?.aborted).toBe(false);
    controller.abort();
    expect(init.signal?.aborted).toBe(true);
  });

  it('does not return webhook response bodies to callers', async () => {
    safeFetchMock.mockResolvedValue(
      new Response('remote response contains secret material', { status: 500 }),
    );
    const registry = new ChannelRegistry();
    await registry.loadConfig({ adapters: { webhook: { type: 'webhook' } } }, '/workspace');

    const result = await registry.send({
      adapter: 'webhook',
      recipient: 'https://example.test/hook',
      text: 'hello',
    });

    expect(result).toMatchObject({ ok: false, errorCategory: 'http_error', httpStatus: 500 });
    expect(JSON.stringify(result)).not.toContain('secret material');
  });

  it('logs bounded metadata without message text or raw adapter errors', async () => {
    const log = vi.fn();
    const registry = new ChannelRegistry();
    registry.setLogger(log);
    registry.register('failing', {
      direction: 'outgoing',
      send: async () => {
        throw new Error('remote body contains configured-secret');
      },
    });

    await registry.send({
      adapter: 'failing',
      recipient: 'target',
      text: 'private message',
      source: 'unit',
    });

    const serialized = JSON.stringify(log.mock.calls);
    expect(serialized).not.toContain('private message');
    expect(serialized).not.toContain('configured-secret');
    expect(log).toHaveBeenCalledWith(
      'message_send_failed',
      { adapter: 'failing', source: 'unit', errorCategory: 'request_failed' },
      'ERROR',
    );
  });
});

describe('ChannelRegistry with two same-type feishu adapters', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    safeFetchMock.mockReset();
    safeFetchMock.mockImplementation((input, init) => globalThis.fetch(input, init));
    larkClients.length = 0;
    larkChannelHandlers.length = 0;
  });

  function feishuIncomingEvent(chatId: string): Record<string, unknown> {
    return {
      messageId: 'om_1',
      chatId,
      chatType: 'p2p',
      senderId: 'ou_user',
      senderName: 'Ada',
      content: 'ping',
      rawContentType: 'text',
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: true,
      createTime: 1,
    };
  }

  async function loadTwoFeishuAdapters(): Promise<{
    registry: ChannelRegistry;
    incoming: IncomingMessage[];
  }> {
    const registry = new ChannelRegistry();
    const incoming: IncomingMessage[] = [];
    registry.setOnIncoming((message) => {
      incoming.push(message);
    });
    await registry.loadConfig(
      {
        adapters: {
          feishu: {
            type: 'feishu',
            appId: 'cli_main',
            appSecret: 'secret_main',
            eventMode: 'websocket',
          },
          feishuInsurance: {
            type: 'feishu',
            appId: 'cli_insurance',
            appSecret: 'secret_insurance',
            eventMode: 'websocket',
            label: '保险',
          },
        },
      },
      '/workspace',
    );
    await registry.startListening();
    return { registry, incoming };
  }

  it('loads both adapters and stamps channelType plus adapterLabel on their incoming messages', async () => {
    const { incoming } = await loadTwoFeishuAdapters();

    expect(larkChannelHandlers).toHaveLength(2);
    larkChannelHandlers[0]?.get('message')?.(feishuIncomingEvent('oc_shared'));
    larkChannelHandlers[1]?.get('message')?.(feishuIncomingEvent('oc_shared'));

    await vi.waitFor(() => expect(incoming).toHaveLength(2));

    expect(incoming[0]).toMatchObject({
      adapter: 'feishu',
      sender: 'oc_shared',
      text: 'ping',
    });
    expect(incoming[0]?.metadata).toMatchObject({ channelType: 'feishu', chatId: 'oc_shared' });
    expect(incoming[0]?.metadata).not.toHaveProperty('adapterLabel');

    expect(incoming[1]).toMatchObject({
      adapter: 'feishuInsurance',
      sender: 'oc_shared',
      text: 'ping',
    });
    expect(incoming[1]?.metadata).toMatchObject({
      channelType: 'feishu',
      adapterLabel: '保险',
      chatId: 'oc_shared',
    });
  });

  it('routes sends to each same-type adapter instance by name', async () => {
    const { registry } = await loadTwoFeishuAdapters();

    await registry.send({ adapter: 'feishu', recipient: 'oc_main', text: 'one', source: 'unit' });
    await registry.send({
      adapter: 'feishuInsurance',
      recipient: 'oc_insurance',
      text: 'two',
      source: 'unit',
    });

    const main = larkClients.find((client) => client.appId === 'cli_main');
    const insurance = larkClients.find((client) => client.appId === 'cli_insurance');
    expect(main?.im.message.create).toHaveBeenCalledTimes(1);
    expect(insurance?.im.message.create).toHaveBeenCalledTimes(1);
    expect(main?.im.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { receive_id_type: 'chat_id' },
        data: expect.objectContaining({ receive_id: 'oc_main' }),
      }),
    );
    expect(insurance?.im.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        params: { receive_id_type: 'chat_id' },
        data: expect.objectContaining({ receive_id: 'oc_insurance' }),
      }),
    );
  });

  it('drops same-type adapter bookkeeping on unregister and config reload', async () => {
    const { registry } = await loadTwoFeishuAdapters();

    expect(registry.unregister('feishuInsurance')).toBe(true);
    expect(registry.getAdapter('feishuInsurance')).toBeUndefined();
    await expect(
      registry.send({ adapter: 'feishuInsurance', recipient: 'oc_x', text: 'gone' }),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('No adapter "feishuInsurance"'),
    });

    await registry.loadConfig(
      {
        adapters: {
          feishu: {
            type: 'feishu',
            appId: 'cli_main',
            appSecret: 'secret_main',
            eventMode: 'off',
          },
        },
      },
      '/workspace',
    );
    expect(registry.getAdapter('feishu')).toBeDefined();
    expect(registry.getAdapter('feishuInsurance')).toBeUndefined();
    await expect(
      registry.send({ adapter: 'feishuInsurance', recipient: 'oc_x', text: 'gone' }),
    ).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining('No adapter "feishuInsurance"'),
    });
  });
});

describe('ChannelRegistry channelType stamping authority', () => {
  beforeEach(() => {
    dingtalkFactoryStub.current = null;
  });

  function stubDingtalkAdapter(selfReportedAdapter: string) {
    dingtalkFactoryStub.current = {
      direction: 'incoming',
      start: async (onMessage: (message: IncomingMessage) => void) => {
        onMessage({ adapter: selfReportedAdapter, sender: 'oc_self', text: 'ping' });
      },
    };
  }

  async function loadAndListen(adapterName: string): Promise<IncomingMessage[]> {
    const registry = new ChannelRegistry();
    const incoming: IncomingMessage[] = [];
    registry.setOnIncoming((message) => {
      incoming.push(message);
    });
    await registry.loadAdapter(adapterName, { type: 'dingtalk' }, '/workspace');
    await registry.startListening(adapterName);
    return incoming;
  }

  it('stamps the configured type when the adapter self-reports a different type', async () => {
    // The fake factory self-reports "feishu" for a config.type "dingtalk"
    // adapter; config.type must win so a drifting factory cannot silently
    // steer downstream type-aware decisions.
    stubDingtalkAdapter('feishu');
    const incoming = await loadAndListen('dingtalkBot');

    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({ adapter: 'dingtalkBot', sender: 'oc_self' });
    expect(incoming[0]?.metadata).toMatchObject({ channelType: 'dingtalk' });
  });

  it('stamps the configured type even when the message has no self-reported type', async () => {
    stubDingtalkAdapter('   ');
    const incoming = await loadAndListen('dingtalkBot');

    expect(incoming).toHaveLength(1);
    expect(incoming[0]).toMatchObject({ adapter: 'dingtalkBot', sender: 'oc_self' });
    expect(incoming[0]?.metadata).toMatchObject({ channelType: 'dingtalk' });
  });
});
