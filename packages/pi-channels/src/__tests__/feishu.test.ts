import { beforeEach, describe, expect, it, test, vi } from 'vitest';

const mockCreateMessage = vi.fn();
const mockReplyMessage = vi.fn();
const mockChatGet = vi.fn();
const mockRequest = vi.fn();
const mockChannelOn = vi.fn();
const mockChannelConnect = vi.fn();
const mockChannelDisconnect = vi.fn();
let channelHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('@larksuiteoapi/node-sdk', () => ({
  AppType: {
    SelfBuild: 0,
    ISV: 1,
  },
  Domain: {
    Feishu: 0,
    Lark: 1,
  },
  LoggerLevel: {
    error: 1,
    warn: 2,
    info: 3,
    debug: 4,
    trace: 5,
  },
  Client: class MockClient {
    im = {
      message: {
        create: mockCreateMessage,
        reply: mockReplyMessage,
      },
      chat: {
        get: mockChatGet,
      },
    };
    request = mockRequest;
  },
  EventDispatcher: class MockEventDispatcher {
    register = vi.fn(() => this);
  },
  adaptDefault: vi.fn(() => vi.fn()),
  createLarkChannel: vi.fn(() => ({
    on: mockChannelOn.mockImplementation(
      (name: string, handler: (...args: unknown[]) => unknown) => {
        channelHandlers.set(name, handler);
      },
    ),
    connect: mockChannelConnect,
    disconnect: mockChannelDisconnect,
  })),
}));

const { createFeishuAdapter } = await import('../adapters/feishu.js');
const lark = await import('@larksuiteoapi/node-sdk');

describe('Feishu adapter', () => {
  beforeEach(() => {
    mockCreateMessage.mockReset();
    mockReplyMessage.mockReset();
    mockChatGet.mockReset();
    mockRequest.mockReset();
    mockChannelOn.mockReset();
    mockChannelConnect.mockReset();
    mockChannelDisconnect.mockReset();
    channelHandlers = new Map();
    mockCreateMessage.mockResolvedValue({ code: 0, data: { message_id: 'om_sent' } });
    mockReplyMessage.mockResolvedValue({ code: 0, data: { message_id: 'om_reply' } });
    mockChatGet.mockResolvedValue({ code: 0, data: { chat: { name: '测试群' } } });
    mockRequest.mockResolvedValue({ data: { code: 0 } });
  });

  test('sends a text message with official SDK Client.im.message.create', async () => {
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'off',
    });

    await adapter.send?.({
      adapter: 'feishu',
      recipient: 'oc_chat',
      text: 'hello',
      source: 'test',
    });

    expect(mockCreateMessage).toHaveBeenCalledWith({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: 'oc_chat',
        msg_type: 'text',
        content: JSON.stringify({ text: '[test]\nhello' }),
      },
    });
  });

  test('strips markdown syntax from outgoing text messages', async () => {
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'off',
    });

    await adapter.send?.({
      adapter: 'feishu',
      recipient: 'oc_chat',
      text: '## 提案已生成\n**确认后写入：**\n- 活动：GBA Conference\n详见[在线表格](https://my.feishu.cn/sheets/abc123)',
    });

    expect(mockCreateMessage).toHaveBeenCalledWith({
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: 'oc_chat',
        msg_type: 'text',
        content: JSON.stringify({
          text: '提案已生成\n确认后写入：\n活动：GBA Conference\n详见在线表格：https://my.feishu.cn/sheets/abc123',
        }),
      },
    });
  });

  test('uses explicit receive id prefix when provided', async () => {
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'off',
    });

    await adapter.send?.({
      adapter: 'feishu',
      recipient: 'open_id:ou_user',
      text: 'hello',
    });

    expect(mockCreateMessage).toHaveBeenCalledWith({
      params: { receive_id_type: 'open_id' },
      data: {
        receive_id: 'ou_user',
        msg_type: 'text',
        content: JSON.stringify({ text: 'hello' }),
      },
    });
  });

  test('replies to the original message when bridge metadata carries messageId', async () => {
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'off',
    });

    await adapter.send?.({
      adapter: 'feishu',
      recipient: 'oc_chat',
      text: 'agent reply',
      metadata: {
        messageId: 'om_inbound',
        threadId: 'omt_thread',
      },
    });

    expect(mockCreateMessage).not.toHaveBeenCalled();
    expect(mockReplyMessage).toHaveBeenCalledWith({
      path: { message_id: 'om_inbound' },
      data: {
        msg_type: 'text',
        content: JSON.stringify({ text: 'agent reply' }),
        reply_in_thread: true,
      },
    });
  });

  test('connects the SDK websocket channel and emits accepted incoming messages', async () => {
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'websocket',
      allowedChatIds: ['oc_allowed'],
    });
    const onMessage = vi.fn();

    await adapter.start?.(onMessage);

    expect(lark.createLarkChannel).toHaveBeenCalledWith(
      expect.objectContaining({
        appId: 'cli_xxx',
        appSecret: 'secret',
        transport: 'websocket',
        policy: expect.objectContaining({
          requireMention: true,
          groupAllowlist: ['oc_allowed'],
        }),
      }),
    );
    expect(mockChannelConnect).toHaveBeenCalledTimes(1);

    channelHandlers.get('message')?.({
      messageId: 'om_1',
      chatId: 'oc_allowed',
      chatType: 'group',
      senderId: 'ou_user',
      senderName: 'Ada',
      content: 'ping',
      rawContentType: 'text',
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: true,
      createTime: 1,
    });

    await vi.waitFor(() => {
      expect(onMessage).toHaveBeenCalledWith({
        adapter: 'feishu',
        sender: 'oc_allowed',
        text: 'ping',
        metadata: expect.objectContaining({
          messageId: 'om_1',
          chatId: 'oc_allowed',
          chatName: '测试群',
          chatType: 'group',
          senderId: 'ou_user',
        }),
      });
    });
    expect(mockRequest).toHaveBeenCalledWith({
      url: '/open-apis/im/v1/messages/om_1/reactions',
      method: 'POST',
      data: {
        reaction_type: {
          emoji_type: 'OK',
        },
      },
    });
  });

  test('stamps the configured label into incoming metadata for multi-bot setups', async () => {
    const labeled = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'websocket',
      label: '保险',
    });
    const unlabeled = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_yyy',
      appSecret: 'secret',
      eventMode: 'websocket',
    });
    const labeledOnMessage = vi.fn();
    const unlabeledOnMessage = vi.fn();

    await labeled.start?.(labeledOnMessage);
    // The shared mock handler map is overwritten by each registration, so
    // capture each adapter's handler before starting the next one.
    const labeledHandler = channelHandlers.get('message');
    await unlabeled.start?.(unlabeledOnMessage);
    const unlabeledHandler = channelHandlers.get('message');

    const incomingEvent = {
      messageId: 'om_1',
      chatId: 'oc_chat',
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
    labeledHandler?.(incomingEvent);
    unlabeledHandler?.(incomingEvent);

    await vi.waitFor(() => expect(labeledOnMessage).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(unlabeledOnMessage).toHaveBeenCalledTimes(1));

    expect(labeledOnMessage.mock.calls[0]?.[0]).toMatchObject({
      adapter: 'feishu',
      metadata: expect.objectContaining({ adapterLabel: '保险', chatId: 'oc_chat' }),
    });
    expect(unlabeledOnMessage.mock.calls[0]?.[0]?.metadata).not.toHaveProperty('adapterLabel');
  });

  test('supports disabling the websocket acknowledgement reaction', async () => {
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'websocket',
      ackReactionEmoji: false,
    });
    const onMessage = vi.fn();

    await adapter.start?.(onMessage);
    channelHandlers.get('message')?.({
      messageId: 'om_1',
      chatId: 'oc_group',
      chatType: 'group',
      senderId: 'ou_user',
      content: 'ping',
      rawContentType: 'text',
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: true,
      createTime: 1,
    });

    await vi.waitFor(() => {
      expect(onMessage).toHaveBeenCalled();
    });
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('rejects HTTP mode without event authentication', async () => {
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'http',
      incoming: { port: 0 },
    });

    await expect(adapter.start?.(vi.fn())).rejects.toThrow(
      'Feishu HTTP mode requires encryptKey for event signature verification',
    );
  });

  it('rejects HTTP mode with only a verification token', async () => {
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'http',
      verificationToken: 'verify-me',
      incoming: { port: 0 },
    });

    await expect(adapter.start?.(vi.fn())).rejects.toThrow(
      'Feishu HTTP mode requires encryptKey for event signature verification',
    );
  });

  it('allows signed HTTP mode and binds to loopback by default', async () => {
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'http',
      encryptKey: 'encrypt-me',
      incoming: { port: 0 },
    });

    await adapter.start?.(vi.fn());
    await adapter.stop?.();

    expect(lark.adaptDefault).toHaveBeenCalledWith('/feishu/events', expect.anything(), {
      autoChallenge: true,
    });
  });

  test('strips a leading bot mention before forwarding websocket messages', async () => {
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'websocket',
      respondToMentionsOnly: true,
    });
    const onMessage = vi.fn();

    await adapter.start?.(onMessage);
    channelHandlers.get('message')?.({
      messageId: 'om_1',
      chatId: 'oc_group',
      chatType: 'group',
      senderId: 'ou_user',
      senderName: 'Ada',
      content: '@AAA建材猫总 你是什么模型',
      rawContentType: 'text',
      resources: [],
      mentions: [
        {
          key: '@_user_1',
          name: 'AAA建材猫总',
          isBot: true,
        },
      ],
      mentionAll: false,
      mentionedBot: true,
      createTime: 1,
    });

    await vi.waitFor(() => {
      expect(onMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          text: '你是什么模型',
        }),
      );
    });
  });

  test('filters group websocket messages that do not mention the bot', async () => {
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'websocket',
      respondToMentionsOnly: true,
    });
    const onMessage = vi.fn();

    await adapter.start?.(onMessage);
    channelHandlers.get('message')?.({
      messageId: 'om_1',
      chatId: 'oc_group',
      chatType: 'group',
      senderId: 'ou_user',
      content: 'ignored',
      rawContentType: 'text',
      resources: [],
      mentions: [],
      mentionAll: false,
      mentionedBot: false,
      createTime: 1,
    });

    expect(onMessage).not.toHaveBeenCalled();
    expect(mockRequest).not.toHaveBeenCalled();
  });
});
