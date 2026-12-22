import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, sep } from 'node:path';
import { getPackageDir } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest';

const mockSpawn = vi.fn();
const mockRm = vi.fn<typeof remove>();
const mockOpen = vi.fn<typeof openFile>();
const { rm: remove, open: openFile } =
  await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
const trustedRuntime = realpathSync.native(process.execPath);
const trustedCli = realpathSync.native(join(getPackageDir(), 'dist', 'cli.js'));
const piExecutableName = process.platform === 'win32' ? 'pi.exe' : 'pi';
const temporaryDirectories = new Set<string>();

vi.mock('node:child_process', () => ({
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  rm: (...args: Parameters<typeof remove>) => mockRm(...args),
  open: (...args: Parameters<typeof openFile>) => mockOpen(...args),
}));

const { ChatBridge, resolvePiCommand } = await import('../bridge.js');

/** The file `/new` rotates a chat to: `<name>.jsonl` → `<name>.1.jsonl`, `<name>.N.jsonl` → `<name>.N+1.jsonl`. */
function nextGeneration(sessionFile: string): string {
  const match = /^(.*?)(?:\.(\d+))?\.jsonl$/.exec(sessionFile)!;
  return `${match[1]}.${Number(match[2] ?? 0) + 1}.jsonl`;
}

function createChild(stdoutText: string, exitCode = 0) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  // Emit only once the bridge attaches its 'close' listener: scheduling at mock
  // setup time races with the real-fs awaits the bridge performs before spawn.
  let scheduled = false;
  const originalOn = child.on.bind(child);
  child.on = ((event: string, listener: (...args: unknown[]) => void) => {
    originalOn(event, listener);
    if (event === 'close' && !scheduled) {
      scheduled = true;
      setTimeout(() => {
        child.stdout.emit('data', Buffer.from(stdoutText));
        child.emit('close', exitCode);
      }, 0);
    }
    return child;
  }) as typeof child.on;
  return child;
}

function createPendingChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => {
    setTimeout(() => child.emit('close', null), 0);
  });
  return child;
}

function createTemporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.add(directory);
  return directory;
}

function writeExecutable(path: string): void {
  writeFileSync(path, '');
  chmodSync(path, 0o755);
}

function createControlledChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
    finish: (stdoutText: string, exitCode?: number) => void;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = vi.fn(() => {
    setTimeout(() => child.emit('close', null), 0);
  });
  child.finish = (stdoutText, exitCode = 0) => {
    child.stdout.emit('data', Buffer.from(stdoutText));
    child.emit('close', exitCode);
  };
  return child;
}

function inboxOf(call: unknown[] | undefined): string {
  const options = call?.[2] as { env?: Record<string, string> } | undefined;
  return options?.env?.PI_CHANNELS_INBOX ?? '';
}

function createTemporaryImage(): { directory: string; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'pi-channels-feishu-image-'));
  const path = join(directory, 'image');
  writeFileSync(path, 'fake-png');
  temporaryDirectories.add(directory);
  return { directory, path };
}

function sessionFileArg(call: unknown[] | undefined): string {
  const args = call?.[1] as string[] | undefined;
  const index = args?.indexOf('--session') ?? -1;
  return index >= 0 ? (args?.[index + 1] ?? '') : '';
}

describe('ChatBridge', () => {
  beforeEach(() => {
    mockSpawn.mockReset();
    mockRm.mockReset().mockImplementation(remove);
    mockOpen.mockReset().mockImplementation(openFile);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    for (const key of [
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_MODEL',
      'MODEL',
      'DESKTOP_PORT',
      'PI_AGENT_WORKSPACE',
    ]) {
      vi.stubEnv(key, '');
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const directory of temporaryDirectories) {
      rmSync(directory, { recursive: true, force: true });
    }
    temporaryDirectories.clear();
  });

  test('runs pi prompt and sends reply with original metadata', async () => {
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'ping',
      metadata: { messageId: 'om_1', threadId: 'omt_1' },
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      trustedRuntime,
      [
        trustedCli,
        '-p',
        '--offline',
        '--no-extensions',
        '--session',
        expect.stringMatching(/^\/workspace\/\.pi\/channel-sessions\/feishu-[0-9a-f]{24}\.jsonl$/),
        '-e',
        expect.stringContaining('bridge-image-history.js'),
        '-e',
        expect.stringContaining('bridge-inbox.js'),
        '来自即时通讯的用户消息：\nping',
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
    await vi.waitFor(() => {
      expect(registry.send).toHaveBeenCalledWith({
        adapter: 'feishu',
        recipient: 'oc_chat',
        text: 'pong',
        metadata: { messageId: 'om_1', threadId: 'omt_1' },
      });
    });
  });

  it('passes image attachments to the Pi CLI as @file arguments', async () => {
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: '请看图',
      attachments: [{ type: 'image', path: '/tmp/feishu-image.png', mimeType: 'image/png' }],
    });

    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
    expect(mockSpawn).toHaveBeenCalledWith(
      trustedRuntime,
      [
        trustedCli,
        '-p',
        '--offline',
        '--no-extensions',
        '--session',
        expect.stringMatching(/^\/workspace\/\.pi\/channel-sessions\/feishu-[0-9a-f]{24}\.jsonl$/),
        '-e',
        expect.stringContaining('bridge-image-history.js'),
        '-e',
        expect.stringContaining('bridge-inbox.js'),
        '@/tmp/feishu-image.png',
        '来自即时通讯的用户消息：\n请看图',
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
  });

  it('loads only the whitelisted extensions in the bridge child session', async () => {
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      {
        injectWhileRunning: false,
        enabled: true,
        // Blank, flag-like and duplicate entries must not reach the child argv.
        extensions: [
          ' npm:@example/pi-thing ',
          '',
          '--no-skills',
          'npm:@example/pi-thing',
          './local-extension.ts',
        ],
      },
      '/workspace',
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'ping',
      metadata: { messageId: 'om_1', threadId: 'omt_1' },
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      trustedRuntime,
      [
        trustedCli,
        '-p',
        '--offline',
        '--no-extensions',
        '--session',
        expect.stringMatching(/^\/workspace\/\.pi\/channel-sessions\/feishu-[0-9a-f]{24}\.jsonl$/),
        '-e',
        expect.stringContaining('bridge-image-history.js'),
        '-e',
        'npm:@example/pi-thing',
        '-e',
        './local-extension.ts',
        '来自即时通讯的用户消息：\nping',
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
  });

  it('loads installed npm: and git: sources instead of letting the offline child skip them', async () => {
    const configDir = createTemporaryDirectory('pi-channels-config-');
    mkdirSync(join(configDir, 'npm', 'node_modules', '@example', 'pi-thing'), { recursive: true });
    mkdirSync(join(configDir, 'git', 'github.com', 'example', 'pi-git'), { recursive: true });
    vi.stubEnv('PI_CODING_AGENT_DIR', configDir);
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      {
        injectWhileRunning: false,
        enabled: true,
        extensions: [
          'npm:@example/pi-thing@1.2.3',
          'git:github.com/example/pi-git#main',
          'npm:@example/pi-missing',
          'git:github.com/example/pi-missing',
        ],
      },
      '/workspace',
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'ping',
      metadata: { messageId: 'om_1', threadId: 'omt_1' },
    });

    expect(mockSpawn).toHaveBeenCalledWith(
      trustedRuntime,
      [
        trustedCli,
        '-p',
        '--offline',
        '--no-extensions',
        '--session',
        expect.stringMatching(/^\/workspace\/\.pi\/channel-sessions\/feishu-[0-9a-f]{24}\.jsonl$/),
        '-e',
        expect.stringContaining('bridge-image-history.js'),
        '-e',
        join(configDir, 'npm', 'node_modules', '@example', 'pi-thing'),
        '-e',
        join(configDir, 'git', 'github.com', 'example', 'pi-git'),
        '-e',
        'npm:@example/pi-missing',
        '-e',
        'git:github.com/example/pi-missing',
        '来自即时通讯的用户消息：\nping',
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
  });

  it('cleans Feishu temporary image attachments after the prompt finishes', async () => {
    const { directory: attachmentDir, path: imagePath } = createTemporaryImage();
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: '请看图',
      attachments: [{ type: 'image', path: imagePath, mimeType: 'image/png' }],
    });

    await vi.waitFor(() =>
      expect(registry.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'pong' })),
    );
    expect(existsSync(attachmentDir)).toBe(false);
  });

  it('forwards an image attachment when the message text is empty', async () => {
    const { directory: attachmentDir, path: imagePath } = createTemporaryImage();
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: '',
      attachments: [{ type: 'image', path: imagePath, mimeType: 'image/png' }],
    });

    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
    expect(mockSpawn).toHaveBeenCalledWith(
      trustedRuntime,
      [
        trustedCli,
        '-p',
        '--offline',
        '--no-extensions',
        '--session',
        expect.stringMatching(/^\/workspace\/\.pi\/channel-sessions\/feishu-[0-9a-f]{24}\.jsonl$/),
        '-e',
        expect.stringContaining('bridge-image-history.js'),
        '-e',
        expect.stringContaining('bridge-inbox.js'),
        `@${imagePath}`,
        '来自即时通讯的用户消息：\n',
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
    await vi.waitFor(() =>
      expect(registry.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'pong' })),
    );
    expect(existsSync(attachmentDir)).toBe(false);
  });

  it('cleans a rejected image attachment when the sender queue is full', async () => {
    const pendingChild = createPendingChild();
    mockSpawn.mockReturnValue(pendingChild);
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      { enabled: true, injectWhileRunning: false, maxConcurrent: 1, maxQueuePerSender: 1 },
      '/workspace',
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'first' });
    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'queued' });
    const { directory, path } = createTemporaryImage();
    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'rejected',
      attachments: [{ type: 'image', path }],
    });

    expect(registry.send).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Queue full (1 pending). Wait or send /abort.' }),
    );
    expect(existsSync(directory)).toBe(false);
    bridge.stop();
  });

  it('runs two adapters side by side while keeping each adapter serial under maxConcurrentPerAdapter', async () => {
    const children: ReturnType<typeof createPendingChild>[] = [];
    mockSpawn.mockImplementation(() => {
      const child = createPendingChild();
      children.push(child);
      return child;
    });
    const registry = {
      getAdapter: vi.fn(() => ({})),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      { enabled: true, maxConcurrent: 2, maxConcurrentPerAdapter: 1 },
      '/workspace',
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_a', text: 'one' });
    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_b', text: 'two' });
    await bridge.handleMessage({ adapter: 'feishuInsurance', sender: 'oc_c', text: 'three' });

    // One slot per adapter: feishu's second chat waits, the insurance bot runs.
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
    const prompts = mockSpawn.mock.calls.map((call) => (call[1] as string[]).at(-1));
    expect(prompts).toEqual(['来自即时通讯的用户消息：\none', '来自即时通讯的用户消息：\nthree']);
    expect(bridge.stats()).toMatchObject({ activePrompts: 2, queued: 1 });

    // Finishing feishu's run frees its slot for the waiting feishu chat.
    children[0]?.stdout.emit('data', Buffer.from('done'));
    children[0]?.emit('close', 0);
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(3));
    expect((mockSpawn.mock.calls[2]?.[1] as string[]).at(-1)).toBe('来自即时通讯的用户消息：\ntwo');
    bridge.stop();
  });

  it('sends one interim progress notice when a prompt outlives progressNoticeMs', async () => {
    const pendingChild = createPendingChild();
    mockSpawn.mockReturnValue(pendingChild);
    const registry = {
      getAdapter: vi.fn(() => ({})),
      send: vi.fn((_message: { text: string }) => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      { enabled: true, progressNoticeMs: 20, progressNoticeText: '还在处理' },
      '/workspace',
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'slow',
      metadata: { messageId: 'om_1' },
    });

    await vi.waitFor(() =>
      expect(registry.send).toHaveBeenCalledWith({
        adapter: 'feishu',
        recipient: 'oc_chat',
        text: '还在处理',
        metadata: { messageId: 'om_1' },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(registry.send.mock.calls.filter(([m]) => m.text === '还在处理')).toHaveLength(1);
    bridge.stop();
  });

  it('skips the progress notice for fast prompts and scheduled turns', async () => {
    mockSpawn.mockImplementation(() => createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({})),
      send: vi.fn((_message: { text: string }) => Promise.resolve({ ok: true })),
    };
    const fast = new ChatBridge(
      { enabled: true, progressNoticeMs: 80, progressNoticeText: '还在处理' },
      '/workspace',
      registry as never,
    );
    fast.start();
    await fast.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'quick' });
    await vi.waitFor(() =>
      expect(registry.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'pong' })),
    );

    const pendingChild = createPendingChild();
    mockSpawn.mockReturnValue(pendingChild);
    const scheduled = new ChatBridge(
      { enabled: true, progressNoticeMs: 10, progressNoticeText: '还在处理' },
      '/workspace',
      registry as never,
    );
    scheduled.start();
    await scheduled.handleMessage({
      adapter: 'feishu',
      sender: 'chat_id:oc_chat',
      text: 'daily',
      metadata: { chatId: 'oc_chat#daily-review', scheduled: true },
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(registry.send.mock.calls.some(([m]) => m.text === '还在处理')).toBe(false);
    scheduled.stop();
  });

  it('cleans queued image attachments when the bridge stops', async () => {
    const pendingChild = createPendingChild();
    mockSpawn.mockReturnValue(pendingChild);
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      { enabled: true, injectWhileRunning: false, maxConcurrent: 1 },
      '/workspace',
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'first' });
    const { directory, path } = createTemporaryImage();
    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'queued',
      attachments: [{ type: 'image', path }],
    });

    bridge.stop();

    await vi.waitFor(() => expect(existsSync(directory)).toBe(false));
  });

  it('does not execute a project-local Pi binary discovered from cwd', async () => {
    const cwd = join(tmpdir(), `pi-channels-bridge-${process.pid}`);
    rmSync(cwd, { recursive: true, force: true });
    try {
      const localBin = join(cwd, 'node_modules', '.bin', 'pi');
      mkdirSync(join(cwd, 'node_modules', '.bin'), { recursive: true });
      writeFileSync(localBin, '#!/bin/sh\n');
      mockSpawn.mockReturnValue(createChild('pong'));
      const registry = {
        getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
        send: vi.fn(() => Promise.resolve({ ok: true })),
      };
      const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
      bridge.start();

      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'ping' });
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());

      expect(mockSpawn.mock.calls[0]?.[0]).toBe(trustedRuntime);
      expect(mockSpawn.mock.calls[0]?.[1]?.[0]).toBe(trustedCli);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('uses pi from PATH when the package CLI is missing', () => {
    const packageDir = createTemporaryDirectory('pi-channels-package-without-cli-');
    const binDir = createTemporaryDirectory('pi-channels-path-bin-');
    const cwd = createTemporaryDirectory('pi-channels-workspace-');
    const binary = join(binDir, piExecutableName);
    writeExecutable(binary);
    vi.stubEnv('PATH', binDir);

    expect(resolvePiCommand('', cwd, packageDir)).toEqual({
      command: realpathSync.native(binary),
      argsPrefix: [],
    });
  });

  it('skips non-executable PATH candidates', () => {
    const packageDir = createTemporaryDirectory('pi-channels-package-without-cli-');
    const directoryBinDir = createTemporaryDirectory('pi-channels-directory-bin-');
    const executableBinDir = createTemporaryDirectory('pi-channels-executable-path-bin-');
    const cwd = createTemporaryDirectory('pi-channels-workspace-');
    mkdirSync(join(directoryBinDir, piExecutableName));
    const executableBinary = join(executableBinDir, piExecutableName);
    writeExecutable(executableBinary);
    const pathEntries = [directoryBinDir];
    if (process.platform !== 'win32') {
      const nonExecutableBinDir = createTemporaryDirectory('pi-channels-non-executable-bin-');
      const nonExecutableBinary = join(nonExecutableBinDir, piExecutableName);
      writeFileSync(nonExecutableBinary, '');
      chmodSync(nonExecutableBinary, 0o644);
      pathEntries.push(nonExecutableBinDir);
    }
    pathEntries.push(executableBinDir);
    vi.stubEnv('PATH', pathEntries.join(delimiter));

    expect(resolvePiCommand('', cwd, packageDir)).toEqual({
      command: realpathSync.native(executableBinary),
      argsPrefix: [],
    });
  });

  it('skips workspace-local Pi binaries when resolving PATH', () => {
    const cwd = createTemporaryDirectory('pi-channels-path-workspace-');
    const localBinDir = join(cwd, 'node_modules', '.bin');
    mkdirSync(localBinDir, { recursive: true });
    const externalBinDir = createTemporaryDirectory('pi-channels-external-path-bin-');
    const localBinary = join(localBinDir, piExecutableName);
    const externalBinary = join(externalBinDir, piExecutableName);
    writeExecutable(localBinary);
    writeExecutable(externalBinary);
    vi.stubEnv('PATH', [localBinDir, externalBinDir].join(delimiter));

    expect(
      resolvePiCommand('', cwd, createTemporaryDirectory('pi-channels-package-without-cli-')),
    ).toEqual({
      command: realpathSync.native(externalBinary),
      argsPrefix: [],
    });
  });

  it('resolves an explicitly configured Pi executable name from PATH', () => {
    const binDir = createTemporaryDirectory('pi-channels-configured-path-bin-');
    const cwd = createTemporaryDirectory('pi-channels-configured-workspace-');
    const binary = join(binDir, piExecutableName);
    writeExecutable(binary);
    vi.stubEnv('PATH', binDir);

    expect(resolvePiCommand(piExecutableName, cwd)).toEqual({
      command: realpathSync.native(binary),
      argsPrefix: [],
    });
  });

  it('rejects an explicit Pi binary inside a dot-prefixed workspace directory', async () => {
    const cwd = join(tmpdir(), `pi-channels-bridge-explicit-${process.pid}`);
    rmSync(cwd, { recursive: true, force: true });
    try {
      const localBin = join(cwd, '..trusted', 'pi');
      mkdirSync(join(cwd, '..trusted'), { recursive: true });
      writeFileSync(localBin, '#!/bin/sh\n');
      mockSpawn.mockReturnValue(createChild('pong'));
      const registry = {
        getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
        send: vi.fn(() => Promise.resolve({ ok: true })),
      };
      const bridge = new ChatBridge({ enabled: true, piBin: localBin }, cwd, registry as never);
      bridge.start();

      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'ping' });
      await vi.waitFor(() => expect(registry.send).toHaveBeenCalled());

      expect(mockSpawn).not.toHaveBeenCalled();
      expect(registry.send).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('must be outside the workspace'),
        }),
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('registers the bridge provider when anthropic-compatible env is configured', async () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://credits.amaster.ai');
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    vi.stubEnv('ANTHROPIC_MODEL', 'kimi-k2.5');
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'ping',
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(mockSpawn).toHaveBeenCalledWith(
      trustedRuntime,
      [
        trustedCli,
        '-p',
        '--offline',
        '--no-extensions',
        '--session',
        expect.stringMatching(/^\/workspace\/\.pi\/channel-sessions\/feishu-[0-9a-f]{24}\.jsonl$/),
        '-e',
        expect.stringContaining('bridge-image-history.js'),
        '-e',
        expect.stringContaining('bridge-inbox.js'),
        '-e',
        expect.stringContaining('bridge-provider.js'),
        '--provider',
        'anthropic-compatible',
        '--model',
        'kimi-k2.5',
        '来自即时通讯的用户消息：\nping',
      ],
      expect.objectContaining({ cwd: '/workspace' }),
    );
    await vi.waitFor(() => {
      expect(registry.send).toHaveBeenCalledWith({
        adapter: 'feishu',
        recipient: 'oc_chat',
        text: 'pong',
      });
    });
  });

  test('uses the same pi session file for multiple messages from the same channel session', async () => {
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'dingtalk',
      sender: 'cid_group',
      text: '第一句',
      metadata: { conversationId: 'cid_group' },
    });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));

    await bridge.handleMessage({
      adapter: 'dingtalk',
      sender: 'cid_group',
      text: '第二句',
      metadata: { conversationId: 'cid_group' },
    });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));

    const firstSessionFile = sessionFileArg(mockSpawn.mock.calls[0]);
    const secondSessionFile = sessionFileArg(mockSpawn.mock.calls[1]);
    expect(firstSessionFile).toMatch(
      /^\/workspace\/\.pi\/channel-sessions\/dingtalk-[0-9a-f]{24}\.jsonl$/,
    );
    expect(secondSessionFile).toBe(firstSessionFile);
  });

  test('persists channel turns to the local pi-agent session endpoint when available', async () => {
    vi.stubEnv('DESKTOP_PORT', '18146');
    vi.stubEnv('PI_AGENT_WORKSPACE', '/workspace');
    vi.stubEnv('ANTHROPIC_MODEL', 'kimi-k2.5');
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://credits.amaster.ai');
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat:thread_1',
      text: 'ping',
      metadata: { chatId: 'oc_chat', chatName: '项目群' },
    });

    await vi.waitFor(() => {
      const channelCalls = fetchMock.mock.calls.filter(
        (call) => call[0] === 'http://127.0.0.1:18146/internal/channel-sessions/turn',
      );
      expect(channelCalls.length).toBeGreaterThanOrEqual(2);
    });
    const channelCalls = fetchMock.mock.calls.filter(
      (call) => call[0] === 'http://127.0.0.1:18146/internal/channel-sessions/turn',
    );
    for (const call of channelCalls) {
      expect(call[0]).toBe('http://127.0.0.1:18146/internal/channel-sessions/turn');
      expect(call[1]).toEqual(
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'x-pi-agent-internal': 'channel-bridge',
          }),
          body: expect.any(String),
        }),
      );
    }
    const started = JSON.parse(
      String(
        channelCalls.find((call) => String(call[1]?.body).includes('"phase":"started"'))?.[1]?.body,
      ),
    );
    expect(started).toMatchObject({
      phase: 'started',
      sessionId: 'oc_chat',
      conversationId: 'oc_chat',
      title: '飞书 / 项目群',
      adapter: 'feishu',
      recipient: 'oc_chat',
      userMessage: 'ping',
      workspaceDir: '/workspace',
    });
    expect(started).not.toHaveProperty('assistantMessage');
    const body = JSON.parse(
      String(
        channelCalls.find((call) => {
          const raw = String(call[1]?.body);
          return raw.includes('"phase":"completed"') && raw.includes('"assistantMessage":"pong"');
        })?.[1]?.body,
      ),
    );
    expect(body).toMatchObject({
      phase: 'completed',
      sessionId: 'oc_chat',
      conversationId: 'oc_chat',
      title: '飞书 / 项目群',
      adapter: 'feishu',
      recipient: 'oc_chat',
      userMessage: 'ping',
      assistantMessage: 'pong',
      workspaceDir: '/workspace',
      model: {
        provider: 'anthropic-compatible',
        model: 'kimi-k2.5',
      },
    });
  });

  it('still replies when the session persistence endpoint hangs', async () => {
    vi.stubEnv('DESKTOP_PORT', '18146');
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => realTimeout(5));
    const fetchMock = vi.fn(
      (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'ping' });

    await vi.waitFor(() =>
      expect(registry.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'pong' })),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:18146/internal/channel-sessions/turn',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  test('acks WeCom messages before running the prompt and finishes with the final reply', async () => {
    mockSpawn.mockReturnValue(createChild('done'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'wecom',
      sender: 'wr_group:user_1',
      text: '@amaster 测试',
      metadata: {
        chatId: 'wr_group',
        replyToMessageId: 'msg_x',
        wecomReplyFrame: { headers: { req_id: 'req_x' } },
      },
    });

    expect(registry.send).toHaveBeenNthCalledWith(1, {
      adapter: 'wecom',
      recipient: 'wr_group:user_1',
      text: '收到，正在处理...',
      metadata: {
        chatId: 'wr_group',
        replyToMessageId: 'msg_x',
        wecomReplyFrame: { headers: { req_id: 'req_x' } },
        wecomReplyFinish: false,
      },
    });
    await vi.waitFor(() => {
      expect(registry.send).toHaveBeenNthCalledWith(2, {
        adapter: 'wecom',
        recipient: 'wr_group:user_1',
        text: 'done',
        metadata: {
          chatId: 'wr_group',
          replyToMessageId: 'msg_x',
          wecomReplyFrame: { headers: { req_id: 'req_x' } },
        },
      });
    });
  });

  test('acks DingTalk messages before running the prompt and finishes with the final reply', async () => {
    mockSpawn.mockReturnValue(createChild('done'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'dingtalk',
      sender: 'cid_group',
      text: '@amaster 测试',
      metadata: {
        conversationId: 'cid_group',
        replyToMessageId: 'msg_ding',
        sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=s1',
        sessionWebhookExpiredTime: Date.now() + 60_000,
      },
    });

    expect(registry.send).toHaveBeenNthCalledWith(1, {
      adapter: 'dingtalk',
      recipient: 'cid_group',
      text: '收到，正在处理...',
      metadata: {
        conversationId: 'cid_group',
        replyToMessageId: 'msg_ding',
        sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=s1',
        sessionWebhookExpiredTime: expect.any(Number),
      },
    });
    await vi.waitFor(() => {
      expect(registry.send).toHaveBeenNthCalledWith(2, {
        adapter: 'dingtalk',
        recipient: 'cid_group',
        text: 'done',
        metadata: {
          conversationId: 'cid_group',
          replyToMessageId: 'msg_ding',
          sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=s1',
          sessionWebhookExpiredTime: expect.any(Number),
        },
      });
    });
  });

  test('handles built-in /status without spawning pi', async () => {
    const registry = {
      getAdapter: vi.fn(),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: '/status',
    });

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(registry.send).toHaveBeenCalledWith({
      adapter: 'feishu',
      recipient: 'oc_chat',
      text: expect.stringContaining('Channel bridge status'),
    });
  });

  it('handles /new before any prompt without creating session storage', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-empty-');
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

    expect(mockSpawn).not.toHaveBeenCalled();
    expect(existsSync(join(cwd, '.pi'))).toBe(false);
    expect(registry.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'Session reset.' }));
  });

  it('rotates to a new session file and keeps the old history when /new resets a session', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-');
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'ping' });
    await vi.waitFor(() =>
      expect(registry.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'pong' })),
    );
    const sessionFile = sessionFileArg(mockSpawn.mock.calls[0]);
    const sessionDir = join(cwd, '.pi', 'channel-sessions');
    expect(sessionFile.startsWith(`${sessionDir}${sep}`)).toBe(true);
    writeFileSync(sessionFile, '{"type":"session"}\n');

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

    expect(existsSync(sessionFile)).toBe(true);
    expect(existsSync(nextGeneration(sessionFile))).toBe(true);
    expect(registry.send).toHaveBeenCalledWith(expect.objectContaining({ text: 'Session reset.' }));

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'ping again' });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
    expect(sessionFileArg(mockSpawn.mock.calls[1])).toBe(nextGeneration(sessionFile));
  });

  it('waits for the aborted child to exit before creating the next session file', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-race-');
    const pendingChild = createPendingChild();
    mockSpawn.mockReturnValue(pendingChild);
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'ping' });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled());
    const sessionFile = sessionFileArg(mockSpawn.mock.calls[0]);
    writeFileSync(sessionFile, '{"type":"session"}\n');

    const reset = bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

    expect(pendingChild.kill).toHaveBeenCalledTimes(1);
    expect(existsSync(nextGeneration(sessionFile))).toBe(false);

    await reset;

    expect(existsSync(sessionFile)).toBe(true);
    expect(existsSync(nextGeneration(sessionFile))).toBe(true);
  });

  it('drops queued messages and cleans their attachments when /new resets a session', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-queue-');
    const pendingChild = createPendingChild();
    mockSpawn.mockReturnValue(pendingChild);
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      { injectWhileRunning: false, enabled: true, maxConcurrent: 1 },
      cwd,
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: 'first' });
    const { directory, path } = createTemporaryImage();
    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: 'queued',
      attachments: [{ type: 'image', path }],
    });

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

    expect(existsSync(directory)).toBe(false);
    expect(registry.send).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Session reset. Dropped 1 queued message(s).' }),
    );
  });

  it('keeps other channel sessions when /new resets one', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-scope-');
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_one', text: 'ping' });
    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_two', text: 'ping' });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
    const firstFile = sessionFileArg(mockSpawn.mock.calls[0]);
    const secondFile = sessionFileArg(mockSpawn.mock.calls[1]);
    expect(firstFile).not.toBe(secondFile);
    writeFileSync(firstFile, '{"type":"session"}\n');
    writeFileSync(secondFile, '{"type":"session"}\n');

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_one', text: '/new' });

    expect(existsSync(nextGeneration(firstFile))).toBe(true);
    expect(existsSync(nextGeneration(secondFile))).toBe(false);
  });

  it('resets running and queued Feishu threads that share the chat session file', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-threads-');
    const child = createPendingChild();
    mockSpawn.mockReturnValue(child);
    const registry = {
      getAdapter: vi.fn(),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      { injectWhileRunning: false, enabled: true, persistSessions: false, maxConcurrent: 1 },
      cwd,
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat:thread_one', text: 'first' });
    const sessionFile = sessionFileArg(mockSpawn.mock.calls[0]);
    writeFileSync(sessionFile, 'old history');
    const { directory, path } = createTemporaryImage();
    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat:thread_two',
      text: 'queued',
      attachments: [{ type: 'image', path }],
    });

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(existsSync(nextGeneration(sessionFile))).toBe(true);
    expect(existsSync(directory)).toBe(false);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(registry.send).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Session reset. Dropped 1 queued message(s).' }),
    );
  });

  it('blocks new prompts until all overlapping resets have finished', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-overlap-');
    mockSpawn.mockImplementation(() => createChild('pong'));
    const registry = {
      getAdapter: vi.fn(),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      { enabled: true, persistSessions: false },
      cwd,
      registry as never,
    );
    bridge.start();
    mkdirSync(join(cwd, '.pi', 'channel-sessions'), { recursive: true });
    const msg = { adapter: 'feishu', sender: 'oc_chat', text: '/new' };
    let finishFirstDeletion = () => {};
    const firstDeletion = new Promise<void>((resolve) => {
      finishFirstDeletion = resolve;
    });
    let finishDeletion = () => {};
    const deletion = new Promise<void>((resolve) => {
      finishDeletion = resolve;
    });
    mockOpen
      .mockImplementationOnce(async (...args) => {
        await firstDeletion;
        return openFile(...args);
      })
      .mockImplementationOnce(async (...args) => {
        await deletion;
        return openFile(...args);
      });
    const first = bridge.handleMessage(msg);
    await vi.waitFor(() => expect(mockOpen).toHaveBeenCalledTimes(1));
    await bridge.handleMessage({ ...msg, text: 'discarded by the second reset' });
    const second = bridge.handleMessage(msg);
    await bridge.handleMessage({ ...msg, text: 'new conversation' });
    finishFirstDeletion();
    await first;
    await vi.waitFor(() => expect(mockOpen).toHaveBeenCalledTimes(2));

    await bridge.handleMessage({ ...msg, text: 'follow-up' });
    try {
      expect(mockSpawn.mock.calls.length).toBe(0);
    } finally {
      finishDeletion();
      await second;
    }
    await vi.waitFor(() => expect(bridge.stats().activePrompts).toBe(0));
    expect(mockSpawn.mock.calls.length).toBe(2);
    expect(registry.send).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'Session reset. Dropped 1 queued message(s).' }),
    );
  });

  it('does not expose filesystem error messages when /new fails', async () => {
    const cwd = createTemporaryDirectory('pi-channels-bridge-reset-error-');
    const registry = {
      getAdapter: vi.fn(),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mkdirSync(join(cwd, '.pi', 'channel-sessions'), { recursive: true });
    mockOpen.mockRejectedValueOnce(
      Object.assign(new Error(`EACCES: permission denied, unlink '${cwd}/private-session.jsonl'`), {
        code: 'EACCES',
      }),
    );
    const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
    bridge.start();
    try {
      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

      expect(registry.send).toHaveBeenCalledWith(
        expect.objectContaining({ text: 'Session reset failed. Please try again.' }),
      );
      expect(log).toHaveBeenCalledWith('[pi-channels] failed to reset channel session');
    } finally {
      log.mockRestore();
    }
  });

  test('/new rotation survives a bridge restart', async () => {
    const cwd = join(tmpdir(), `pi-channels-bridge-new-restart-${process.pid}`);
    rmSync(cwd, { recursive: true, force: true });
    mkdirSync(cwd, { recursive: true });
    try {
      mockSpawn.mockReturnValue(createChild('pong'));
      const registry = {
        getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
        send: vi.fn(() => Promise.resolve({ ok: true })),
      };
      const first = new ChatBridge({ enabled: true }, cwd, registry as never);
      first.start();
      await first.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '旧上下文' });
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
      await first.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

      const second = new ChatBridge({ enabled: true }, cwd, registry as never);
      second.start();
      await second.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '新会话' });
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));

      expect(sessionFileArg(mockSpawn.mock.calls[1])).toMatch(
        /[\\/]feishu-[0-9a-f]{24}\.1\.jsonl$/,
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('keeps the same chat id from two feishu adapters in distinct session files', async () => {
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_shared',
      text: '第一条',
    });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));

    await bridge.handleMessage({
      adapter: 'feishuInsurance',
      sender: 'oc_shared',
      text: '第二条',
      metadata: { channelType: 'feishu', chatId: 'oc_shared' },
    });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));

    const fingerprint = (key: string) =>
      createHash('sha256').update(key).digest('hex').slice(0, 24);
    expect(sessionFileArg(mockSpawn.mock.calls[0])).toBe(
      `/workspace/.pi/channel-sessions/feishu-${fingerprint('feishu:oc_shared')}.jsonl`,
    );
    expect(sessionFileArg(mockSpawn.mock.calls[1])).toBe(
      `/workspace/.pi/channel-sessions/feishuInsurance-${fingerprint('feishuInsurance:oc_shared')}.jsonl`,
    );
  });

  test('takes a labeled second adapter session id from metadata chatId and titles it with the label', async () => {
    vi.stubEnv('DESKTOP_PORT', '18147');
    vi.stubEnv('PI_AGENT_WORKSPACE', '/workspace');
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    await bridge.handleMessage({
      adapter: 'feishuInsurance',
      sender: 'oc_legacy:thread_9',
      text: 'ping',
      metadata: {
        channelType: 'feishu',
        chatId: 'oc_real_chat',
        chatName: '项目群',
        adapterLabel: '保险',
      },
    });

    await vi.waitFor(() => {
      const channelCalls = fetchMock.mock.calls.filter(
        (call) => call[0] === 'http://127.0.0.1:18147/internal/channel-sessions/turn',
      );
      expect(channelCalls.length).toBeGreaterThanOrEqual(2);
    });
    const channelCalls = fetchMock.mock.calls.filter(
      (call) => call[0] === 'http://127.0.0.1:18147/internal/channel-sessions/turn',
    );
    const started = JSON.parse(
      String(
        channelCalls.find((call) => String(call[1]?.body).includes('"phase":"started"'))?.[1]?.body,
      ),
    );
    // The session id comes from metadata.chatId (feishu branch via channelType),
    // not from the sender prefix, and the title carries the bot label.
    expect(started).toMatchObject({
      phase: 'started',
      sessionId: 'oc_real_chat',
      conversationId: 'oc_real_chat',
      title: '飞书·保险 / 项目群',
      adapter: 'feishuInsurance',
      recipient: 'oc_real_chat',
    });
  });

  test('legacy feishu messages without channelType metadata keep the old session id and title', async () => {
    vi.stubEnv('DESKTOP_PORT', '18148');
    vi.stubEnv('PI_AGENT_WORKSPACE', '/workspace');
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    mockSpawn.mockReturnValue(createChild('pong'));
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge({ enabled: true }, '/workspace', registry as never);
    bridge.start();

    // chatId present: session id falls back through metadata.chatId.
    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat:thread_1',
      text: 'ping',
      metadata: { chatId: 'oc_chat', chatName: '项目群' },
    });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));

    // chatId absent: session id falls back to the sender prefix.
    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_fallback:thread_2',
      text: 'ping',
    });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));

    const fingerprint = (key: string) =>
      createHash('sha256').update(key).digest('hex').slice(0, 24);
    expect(sessionFileArg(mockSpawn.mock.calls[0])).toBe(
      `/workspace/.pi/channel-sessions/feishu-${fingerprint('feishu:oc_chat')}.jsonl`,
    );
    expect(sessionFileArg(mockSpawn.mock.calls[1])).toBe(
      `/workspace/.pi/channel-sessions/feishu-${fingerprint('feishu:oc_fallback')}.jsonl`,
    );

    const channelCalls = fetchMock.mock.calls.filter(
      (call) => call[0] === 'http://127.0.0.1:18148/internal/channel-sessions/turn',
    );
    const started = JSON.parse(
      String(
        channelCalls.find((call) => String(call[1]?.body).includes('"phase":"started"'))?.[1]?.body,
      ),
    );
    expect(started).toMatchObject({
      phase: 'started',
      sessionId: 'oc_chat',
      title: '飞书 / 项目群',
      adapter: 'feishu',
    });
  });
  test('/new aborts the running prompt, drops queued messages, and cleans their attachments', async () => {
    mockSpawn.mockReturnValue(createPendingChild());
    const registry = {
      getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
      send: vi.fn(() => Promise.resolve({ ok: true })),
    };
    const bridge = new ChatBridge(
      { enabled: true, injectWhileRunning: false },
      '/workspace',
      registry as never,
    );
    bridge.start();

    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '慢问题' });
    await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
    const { directory, path } = createTemporaryImage();
    await bridge.handleMessage({
      adapter: 'feishu',
      sender: 'oc_chat',
      text: '排队消息',
      attachments: [{ type: 'image', path }],
    });
    await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });

    expect(registry.send).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('Session reset') }),
    );
    await vi.waitFor(() => expect(existsSync(directory)).toBe(false));
    await vi.waitFor(() =>
      expect(registry.send).toHaveBeenCalledWith(expect.objectContaining({ text: '(aborted)' })),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    bridge.stop();
  });

  describe('messages sent while the chat is still running', () => {
    function setupInjection() {
      const cwd = mkdtempSync(join(tmpdir(), 'pi-channels-inject-'));
      temporaryDirectories.add(cwd);
      const children: ReturnType<typeof createControlledChild>[] = [];
      mockSpawn.mockImplementation(() => {
        const child = createControlledChild();
        children.push(child);
        return child;
      });
      const registry = {
        getAdapter: vi.fn(() => ({ sendTyping: vi.fn(() => Promise.resolve()) })),
        send: vi.fn(() => Promise.resolve({ ok: true })),
      };
      const bridge = new ChatBridge({ enabled: true }, cwd, registry as never);
      bridge.start();
      return { cwd, children, registry, bridge };
    }

    async function injectedFile(inbox: string): Promise<string> {
      let name = '';
      await vi.waitFor(() => {
        name = readdirSync(inbox).find((entry) => entry.endsWith('.json')) ?? '';
        expect(name).not.toBe('');
      });
      return join(inbox, name);
    }

    it('joins the running prompt and settles with its single reply', async () => {
      const { children, registry, bridge } = setupInjection();
      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '先发截图' });
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
      const inbox = inboxOf(mockSpawn.mock.calls[0]);
      expect(inbox).toContain(join('.pi', 'channel-inbox'));

      const { path: imagePath } = createTemporaryImage();
      const settled = vi.fn();
      await bridge.handleMessage(
        {
          adapter: 'feishu',
          sender: 'oc_chat',
          text: '下午也有',
          attachments: [{ type: 'image', path: imagePath, mimeType: 'image/png' }],
        },
        { onSettled: settled },
      );
      const file = await injectedFile(inbox);
      const entry = JSON.parse(readFileSync(file, 'utf8')) as {
        text: string;
        images: Array<{ path: string }>;
      };
      expect(entry.text).toContain('你处理上一条时又发来的');
      expect(entry.text).toContain('下午也有');
      expect(entry.images).toHaveLength(1);
      expect(existsSync(entry.images[0]!.path)).toBe(true);

      // The child's inbox extension saw it enter the conversation.
      renameSync(file, file.replace(/\.json$/, '.delivered'));
      children[0]!.finish('两条一起处理了');

      await vi.waitFor(() =>
        expect(settled).toHaveBeenCalledWith({ ok: true, reply: '两条一起处理了' }),
      );
      const replies = registry.send.mock.calls.filter(
        (call: unknown[]) => (call[0] as { text?: string }).text === '两条一起处理了',
      );
      expect(replies).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(existsSync(inbox)).toBe(false);
      bridge.stop();
    });

    it('queues an injection the run never took as the next turn', async () => {
      const { children, bridge } = setupInjection();
      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '第一条' });
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '晚到的一条' });
      await injectedFile(inboxOf(mockSpawn.mock.calls[0]));

      children[0]!.finish('只回了第一条');

      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
      const args = mockSpawn.mock.calls[1]?.[1] as string[];
      expect(args.at(-1)).toBe('来自即时通讯的用户消息：\n晚到的一条');
      children[1]!.finish('ok');
      bridge.stop();
    });

    it('keeps scheduled turns out of injection on both sides', async () => {
      const { children, bridge } = setupInjection();
      await bridge.handleMessage({
        adapter: 'feishu',
        sender: 'oc_chat',
        text: '晚间盘点',
        metadata: { scheduled: true },
      });
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
      expect(inboxOf(mockSpawn.mock.calls[0])).toBe('');
      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '客户的消息' });
      children[0]!.finish('盘点');
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(2));
      expect((mockSpawn.mock.calls[1]?.[1] as string[]).at(-1)).toContain('客户的消息');
      children[1]!.finish('ok');
      bridge.stop();
    });

    it('/new drops injections the aborted run never took', async () => {
      const { bridge } = setupInjection();
      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '慢问题' });
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledTimes(1));
      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '追加' });
      await injectedFile(inboxOf(mockSpawn.mock.calls[0]));
      await bridge.handleMessage({ adapter: 'feishu', sender: 'oc_chat', text: '/new' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(mockSpawn).toHaveBeenCalledTimes(1);
      bridge.stop();
    });
  });
});
