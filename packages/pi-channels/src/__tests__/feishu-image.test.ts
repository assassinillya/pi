import { readFile, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockChatGet = vi.fn();
const mockRequest = vi.fn();
const mockMessageResourceGet = vi.fn();
const mockMessageList = vi.fn();
const mockDownloadResource = vi.fn();
const mockChannelOn = vi.fn();
const mockChannelConnect = vi.fn();
const mockChannelDisconnect = vi.fn();
let channelHandlers = new Map<string, (...args: unknown[]) => unknown>();
let dispatcherHandlers = new Map<string, (...args: unknown[]) => unknown>();
let capturedClientOptions: Record<string, unknown> | undefined;
const temporaryDirectories = new Set<string>();

function trackAttachments(message: unknown): void {
  if (!message || typeof message !== 'object') return;
  const attachments = (message as { attachments?: unknown }).attachments;
  if (!Array.isArray(attachments)) return;
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== 'object') continue;
    const path = (attachment as { path?: unknown }).path;
    if (typeof path === 'string') temporaryDirectories.add(dirname(path));
  }
}

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Domain: { Feishu: 0, Lark: 1 },
  LoggerLevel: { error: 1, warn: 2, info: 3, debug: 4, trace: 5 },
  Client: class MockClient {
    constructor(options: Record<string, unknown>) {
      capturedClientOptions = options;
    }
    im = {
      chat: { get: mockChatGet },
      v1: { messageResource: { get: mockMessageResourceGet }, message: { list: mockMessageList } },
    };
    request = mockRequest;
  },
  EventDispatcher: class MockEventDispatcher {
    register = vi.fn((handlers: Record<string, (...args: unknown[]) => unknown>) => {
      dispatcherHandlers = new Map(Object.entries(handlers));
      return this;
    });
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
    downloadResource: mockDownloadResource,
  })),
}));

const { createFeishuAdapter } = await import('../adapters/feishu.js');

const imageNormalizedMessage = {
  messageId: 'om_image_ws',
  chatId: 'oc_chat',
  chatType: 'group',
  senderId: 'ou_sender',
  content: '![image](img_v3_demo)',
  rawContentType: 'image',
  resources: [{ type: 'image', fileKey: 'img_v3_demo' }],
  mentions: [],
  mentionAll: false,
  mentionedBot: true,
  createTime: 1,
};

const imageRawEvent = {
  event_id: 'evt_image_http',
  sender: { sender_id: { open_id: 'ou_sender' } },
  message: {
    message_id: 'om_image_http',
    chat_id: 'oc_chat',
    chat_type: 'group',
    message_type: 'image',
    content: JSON.stringify({ image_key: 'img_v3_demo' }),
  },
};

const postNormalizedMessage = {
  messageId: 'om_post_ws',
  chatId: 'oc_chat',
  chatType: 'group',
  senderId: 'ou_sender',
  content: '**Post**\n\nhello\n![image](img_v3_demo)',
  rawContentType: 'post',
  resources: [{ type: 'image', fileKey: 'img_v3_demo' }],
  mentions: [],
  mentionAll: false,
  mentionedBot: true,
  createTime: 1,
};

const mixedPostNormalizedMessage = {
  messageId: 'om_post_mixed',
  chatId: 'oc_chat',
  chatType: 'group',
  senderId: 'ou_sender',
  content: '**Post**\n\nhello\n![image](img_v3_ok)\n![image](img_v3_broken)',
  rawContentType: 'post',
  resources: [
    { type: 'image', fileKey: 'img_v3_ok' },
    { type: 'image', fileKey: 'img_v3_broken' },
  ],
  mentions: [],
  mentionAll: false,
  mentionedBot: true,
  createTime: 1,
};

describe('Feishu adapter', () => {
  beforeEach(() => {
    channelHandlers = new Map();
    dispatcherHandlers = new Map();
    mockMessageResourceGet.mockReset();
    mockMessageResourceGet.mockResolvedValue({
      getReadableStream: () => Readable.from([Buffer.from('fake-png')]),
      headers: { 'content-type': 'image/png' },
    });
    mockDownloadResource.mockReset();
    mockMessageList.mockReset();
    mockRequest.mockReset();
  });

  afterEach(async () => {
    await Promise.all(
      [...temporaryDirectories].map((directory) => rm(directory, { recursive: true, force: true })),
    );
    temporaryDirectories.clear();
  });

  it('downloads an SDK-normalized image and forwards it as an attachment', async () => {
    const onMessage = vi.fn(trackAttachments);
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'websocket',
    });

    await adapter.start?.(onMessage);
    await channelHandlers.get('message')?.(imageNormalizedMessage);

    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
    const emitted = onMessage.mock.calls[0]?.[0] as {
      attachments?: Array<{ path: string; type: string; mimeType?: string; size?: number }>;
    };
    expect(emitted.attachments).toHaveLength(1);
    expect(emitted.attachments?.[0]).toMatchObject({
      type: 'image',
      mimeType: 'image/png',
      size: 8,
    });
    expect(await readFile(emitted.attachments![0]!.path)).toEqual(Buffer.from('fake-png'));
    expect(mockMessageResourceGet).toHaveBeenCalledWith({
      path: { message_id: 'om_image_ws', file_key: 'img_v3_demo' },
      params: { type: 'image' },
    });
    expect(mockDownloadResource).not.toHaveBeenCalled();
    await adapter.stop?.();
  });

  it('downloads an HTTP image event and forwards it as an attachment', async () => {
    const onMessage = vi.fn(trackAttachments);
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'http',
      encryptKey: 'encrypt-me',
      incoming: { port: 0 },
    });

    await adapter.start?.(onMessage);
    await dispatcherHandlers.get('im.message.receive_v1')?.(imageRawEvent);

    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
    const emitted = onMessage.mock.calls[0]?.[0] as {
      attachments?: Array<{ path: string; type: string; mimeType?: string; size?: number }>;
    };
    expect(emitted.attachments).toHaveLength(1);
    expect(emitted.attachments?.[0]).toMatchObject({
      type: 'image',
      mimeType: 'image/png',
      size: 8,
    });
    expect(await readFile(emitted.attachments![0]!.path)).toEqual(Buffer.from('fake-png'));
    expect(mockMessageResourceGet).toHaveBeenCalledWith({
      path: { message_id: 'om_image_http', file_key: 'img_v3_demo' },
      params: { type: 'image' },
    });
    expect(mockDownloadResource).not.toHaveBeenCalled();
    await adapter.stop?.();
  });

  it('downloads embedded post images and forwards them together with the text', async () => {
    const onMessage = vi.fn(trackAttachments);
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'websocket',
    });

    await adapter.start?.(onMessage);
    await channelHandlers.get('message')?.(postNormalizedMessage);

    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
    const emitted = onMessage.mock.calls[0]?.[0] as {
      text?: string;
      attachments?: Array<{ path: string; type: string }>;
    };
    expect(emitted.text).toBe(postNormalizedMessage.content);
    expect(emitted.attachments).toHaveLength(1);
    expect(emitted.attachments?.[0]).toMatchObject({ type: 'image' });
    expect(mockMessageResourceGet).toHaveBeenCalledWith({
      path: { message_id: 'om_post_ws', file_key: 'img_v3_demo' },
      params: { type: 'image' },
    });
    await adapter.stop?.();
  });

  it('keeps the post text and reports the loss when one embedded image fails to download', async () => {
    const onMessage = vi.fn(trackAttachments);
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'websocket',
    });
    mockMessageResourceGet.mockImplementation(({ path }: { path: { file_key: string } }) => {
      if (path.file_key === 'img_v3_broken') {
        return Promise.reject(new Error('download failed'));
      }
      return Promise.resolve({
        getReadableStream: () => Readable.from([Buffer.from('fake-png')]),
        headers: { 'content-type': 'image/png' },
      });
    });

    await adapter.start?.(onMessage);
    await channelHandlers.get('message')?.(mixedPostNormalizedMessage);

    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
    const emitted = onMessage.mock.calls[0]?.[0] as {
      text?: string;
      attachments?: Array<{ type: string }>;
    };
    // The text survives and the failure is reported instead of dropping the message.
    expect(emitted.text).toContain('hello');
    expect(emitted.text).toContain('1 张图片下载失败');
    expect(emitted.attachments).toHaveLength(1);
    await adapter.stop?.();
  });

  it('downloads every image of a burst the SDK merged under the last message id', async () => {
    // Two screenshots sent back to back reach the handler as one message that
    // keeps only the second message id; the first image 400s under it
    // (2026-10-07: one of two screenshots never reached the model).
    const onMessage = vi.fn(trackAttachments);
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'websocket',
    });
    mockMessageResourceGet.mockImplementation(
      ({ path }: { path: { message_id: string; file_key: string } }) => {
        const owner = path.file_key === 'img_v3_first' ? 'om_first' : 'om_second';
        if (path.message_id !== owner) {
          return Promise.reject(new Error('Request failed with status code 400'));
        }
        return Promise.resolve({
          getReadableStream: () => Readable.from([Buffer.from('fake-png')]),
          headers: { 'content-type': 'image/png' },
        });
      },
    );
    mockMessageList.mockResolvedValue({
      code: 0,
      data: {
        items: [
          { message_id: 'om_first', msg_type: 'image', body: { content: JSON.stringify({ image_key: 'img_v3_first' }) } },
          { message_id: 'om_second', msg_type: 'image', body: { content: JSON.stringify({ image_key: 'img_v3_second' }) } },
        ],
      },
    });

    await adapter.start?.(onMessage);
    await channelHandlers.get('message')?.({
      ...imageNormalizedMessage,
      messageId: 'om_second',
      content: '![image](img_v3_first)\n\n![image](img_v3_second)',
      resources: [
        { type: 'image', fileKey: 'img_v3_first' },
        { type: 'image', fileKey: 'img_v3_second' },
      ],
      createTime: 1791380188000,
    });

    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
    const emitted = onMessage.mock.calls[0]?.[0] as { text?: string; attachments?: unknown[] };
    expect(emitted.attachments).toHaveLength(2);
    expect(emitted.text ?? '').not.toContain('下载失败');
    expect(mockMessageResourceGet).toHaveBeenCalledWith({
      path: { message_id: 'om_first', file_key: 'img_v3_first' },
      params: { type: 'image' },
    });
    expect(mockMessageList).toHaveBeenCalledTimes(1);
    await adapter.stop?.();
  });

  it('logs the underlying error and file key when an embedded image fails to download', async () => {
    const log = vi.fn();
    const onMessage = vi.fn(trackAttachments);
    const adapter = createFeishuAdapter(
      { type: 'feishu', appId: 'cli_xxx', appSecret: 'secret', eventMode: 'websocket' },
      { log },
    );
    mockMessageResourceGet.mockImplementation(({ path }: { path: { file_key: string } }) => {
      if (path.file_key === 'img_v3_broken') {
        return Promise.reject(new Error('Feishu API error 1063005: image resource expired'));
      }
      return Promise.resolve({
        getReadableStream: () => Readable.from([Buffer.from('fake-png')]),
        headers: { 'content-type': 'image/png' },
      });
    });

    await adapter.start?.(onMessage);
    await channelHandlers.get('message')?.(mixedPostNormalizedMessage);

    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
    // The swallowed per-file cause is exactly what made the 2026-09-07
    // download failure undiagnosable; the WARN entry must carry it.
    const warnCalls = log.mock.calls.filter(([event]) => event === 'feishu-image-download-failed');
    expect(warnCalls.length).toBeGreaterThan(0);
    const flattened = JSON.stringify(warnCalls.map(([, data]) => data));
    expect(flattened).toContain('img_v3_broken');
    expect(flattened).toContain('image resource expired');
    await adapter.stop?.();
  });

  it('serializes SDK logger object arguments readably', async () => {
    const log = vi.fn();
    const adapter = createFeishuAdapter(
      { type: 'feishu', appId: 'cli_xxx', appSecret: 'secret', eventMode: 'websocket' },
      { log },
    );

    await adapter.start?.(vi.fn());
    const logger = capturedClientOptions?.logger as
      | {
          error: (...messages: unknown[]) => void;
        }
      | undefined;
    expect(logger).toBeTruthy();
    logger!.error({ code: 999, msg: 'boom' }, { requestId: 'req-1' });

    const sdkCall = log.mock.calls.find(([event]) => event === 'feishu-sdk');
    expect(sdkCall).toBeTruthy();
    const message = String(sdkCall?.[1] && (sdkCall[1] as { message?: unknown }).message);
    expect(message).not.toContain('[object Object]');
    expect(message).toContain('999');
    expect(message).toContain('boom');
    expect(message).toContain('req-1');
    await adapter.stop?.();
  });

  it('reports the loss to the model when a pure-image message fails to download', async () => {
    const onMessage = vi.fn(trackAttachments);
    const adapter = createFeishuAdapter({
      type: 'feishu',
      appId: 'cli_xxx',
      appSecret: 'secret',
      eventMode: 'websocket',
    });
    mockMessageResourceGet.mockRejectedValue(new Error('download failed'));

    await adapter.start?.(onMessage);
    await channelHandlers.get('message')?.(imageNormalizedMessage);

    await vi.waitFor(() => expect(onMessage).toHaveBeenCalledTimes(1));
    const emitted = onMessage.mock.calls[0]?.[0] as { text?: string };
    // No silent drop: the model learns the image was lost so it can ask for a resend.
    expect(emitted.text).toContain('1 张图片下载失败');
    expect(onMessage.mock.calls[0]?.[0]).not.toHaveProperty('attachments');
    await adapter.stop?.();
  });
});
