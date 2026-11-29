import { readdirSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

/**
 * Loaded into a bridge-spawned Pi only. While the prompt runs, messages the
 * bridge drops into `PI_CHANNELS_INBOX` are steered into the same run, so a
 * remark sent after a screenshot is answered together with it instead of as
 * a second turn. A file is renamed `.queued` once handed to Pi and
 * `.delivered` once it is seen entering the conversation; the bridge queues
 * every other file again after the process exits.
 */

type InboxEntry = { text: string; images?: Array<{ path: string; mimeType?: string }> };

const POLL_MS = 250;

export default function bridgeInbox(pi: ExtensionAPI): void {
  const inbox = process.env.PI_CHANNELS_INBOX?.trim();
  if (!inbox) return;
  let context: ExtensionContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const waiting = new Map<string, string>();

  const poll = () => {
    // Idle means the run has not started or is over: a steer then would
    // either start a stray turn or be lost, so the file stays for the bridge.
    if (!context || context.isIdle()) return;
    let names: string[];
    try {
      names = readdirSync(inbox)
        .filter((name) => name.endsWith('.json'))
        .sort();
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(inbox, name);
      const queuedPath = path.replace(/\.json$/, '.queued');
      try {
        renameSync(path, queuedPath);
      } catch {
        continue;
      }
      try {
        const entry = JSON.parse(readFileSync(queuedPath, 'utf8')) as InboxEntry;
        const images = (entry.images ?? []).map((image) => ({
          type: 'image' as const,
          data: readFileSync(image.path).toString('base64'),
          mimeType: image.mimeType ?? 'image/png',
        }));
        // Like Pi's own attachments, each image carries its local path, so the
        // model can hand that screenshot to a tool. Without it the model only
        // knew the first message's path and attached that screenshot instead.
        const markers = (entry.images ?? []).map((image) => `<file name="${image.path}"></file>`);
        const text = [...markers, entry.text].join('\n');
        pi.sendUserMessage([{ type: 'text', text }, ...images], { deliverAs: 'steer' });
        waiting.set(queuedPath, entry.text);
      } catch {
        try {
          renameSync(queuedPath, path);
        } catch {
          // Left as `.queued`: the bridge treats it as undelivered.
        }
      }
    }
  };

  pi.on('session_start', (_event, ctx) => {
    context = ctx;
    if (!timer) {
      timer = setInterval(poll, POLL_MS);
      timer.unref?.();
    }
  });

  pi.on('message_end', (event) => {
    if (event.message.role !== 'user' || waiting.size === 0) return;
    const text = messageText(event.message);
    for (const [queuedPath, expected] of waiting) {
      if (!text.includes(expected)) continue;
      waiting.delete(queuedPath);
      try {
        renameSync(queuedPath, queuedPath.replace(/\.queued$/, '.delivered'));
      } catch {
        // Without the marker the bridge would run it twice; nothing better to do.
      }
      return;
    }
  });

  pi.on('session_shutdown', () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  });
}

function messageText(message: { content?: unknown }): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part && typeof part === 'object' && (part as { type?: unknown }).type === 'text'
        ? String((part as { text?: unknown }).text ?? '')
        : '',
    )
    .join('\n');
}
