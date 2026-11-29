import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

/**
 * Loaded into every bridge-spawned Pi. A chat session keeps every screenshot
 * the customer ever sent, and Pi resends the whole conversation on each model
 * call: on 2026-11-29 one chat carried 37 screenshots (23.5 MB of base64), so
 * every call spent about a minute uploading over the server's ~3 Mbit/s link.
 *
 * Before each call, images from earlier runs are replaced by a short note. The
 * session file keeps them, and the note tells the model how to look again. The
 * current run keeps its images, including screenshots steered in while it runs.
 */

const USER_IMAGE_NOTE =
  '[较早的截图，已处理过，不再随请求重发；原图路径见这条消息里的 <file name="…"> 标记，需要再看就用 read 读取]';
const TOOL_IMAGE_NOTE = '[较早读取的图片，不再随请求重发；需要再看就重新 read 那个文件]';

type ContentPart = { type?: unknown; text?: unknown; [key: string]: unknown };
type ContextMessage = {
  role?: unknown;
  content?: unknown;
  timestamp?: unknown;
  [key: string]: unknown;
};

export default function bridgeImageHistory(pi: ExtensionAPI): void {
  // Timestamp of the message that started the current run; images from
  // messages before it belong to earlier runs.
  let runStart: number | undefined;
  let runStarting = false;

  pi.on('agent_start', () => {
    runStarting = true;
  });

  pi.on('context', (event) => {
    const messages = event.messages as unknown as ContextMessage[];
    if (runStarting || runStart === undefined) {
      runStart = lastUserTimestamp(messages) ?? runStart;
      runStarting = false;
    }
    const pruned = pruneEarlierImages(messages, runStart);
    return pruned === messages ? undefined : { messages: pruned as never };
  });
}

/** Replace images in messages older than `runStart`; returns the input unchanged when there are none. */
export function pruneEarlierImages(
  messages: ContextMessage[],
  runStart: number | undefined,
): ContextMessage[] {
  if (runStart === undefined) return messages;
  let changed = false;
  const result = messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    const timestamp = typeof message.timestamp === 'number' ? message.timestamp : undefined;
    if (timestamp !== undefined && timestamp >= runStart) return message;
    const content = message.content as ContentPart[];
    if (!content.some((part) => part?.type === 'image')) return message;
    changed = true;
    const note = message.role === 'toolResult' ? TOOL_IMAGE_NOTE : USER_IMAGE_NOTE;
    return {
      ...message,
      content: content.map((part) =>
        part?.type === 'image' ? { type: 'text', text: note } : part,
      ),
    };
  });
  return changed ? result : messages;
}

function lastUserTimestamp(messages: ContextMessage[]): number | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'user' && typeof message.timestamp === 'number') return message.timestamp;
  }
  return undefined;
}
