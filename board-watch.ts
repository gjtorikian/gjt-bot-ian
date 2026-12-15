import { workgraph } from './workgraph-v1.ts';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { NotifyClient } from './local-api.ts';

// Poll workgraphd or the legacy board and send a DM on new attention.

// One card that needs a person, as the board lists it.
export interface BoardItem {
  projectId: string;
  project: string;
  id: string;
  title: string;
  kind: string;
  pullRequest: string | null;
  path?: string;
  attentionId?: string;
}

export interface BoardWatchConfig {
  profile?: string;
  url: string;
  pollMs: number;
  user: string;
  stateFile: string;
}

export interface BoardWatchOptions {
  config: BoardWatchConfig;
  client: NotifyClient;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

const DEFAULT_URL = 'http://127.0.0.1:4517';
const DEFAULT_POLL_MS = 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const MAX_TASKS = 5;

// What is worth a message. The kinds left out are not
// news: a draft or a halt is the user's own doing, and a card with no review
// yet is about to get one.
const ALERTS = new Set([
  'decision', 'plan', 'escalated', 'interrupted', 'review-ready',
  'review-failed', 'verified', 'delivered',
]);

// Polling is on unless BOT_BOARD_POLL_MS is 0. Returns null when it is off.
// With several allowed users there is no way to guess who the board's owner
// is, so BOT_BOARD_USER has to say.
export function boardWatchConfig(
  env: Record<string, string | undefined>,
  allowedUsers: ReadonlySet<string>,
): BoardWatchConfig | null {
  const raw = env.BOT_BOARD_POLL_MS;
  if (raw !== undefined && raw.trim() !== '' && !/^\d+$/.test(raw.trim())) {
    throw new Error('BOT_BOARD_POLL_MS must be a whole number of milliseconds (0 turns the board watch off).');
  }
  const pollMs = raw === undefined || raw.trim() === '' ? DEFAULT_POLL_MS : Number(raw);
  if (pollMs === 0) return null;
  if (pollMs < 5_000) throw new Error('BOT_BOARD_POLL_MS must be at least 5000, or 0 to turn the board watch off.');

  const url = boardUrl(env);

  const user = env.BOT_BOARD_USER || (allowedUsers.size === 1 ? [...allowedUsers][0] : undefined);
  if (!user || !allowedUsers.has(user) || !/^[UW][A-Z0-9]+$/.test(user)) {
    throw new Error('Set BOT_BOARD_USER to the member of SLACK_ALLOWED_USERS who should hear from the board, or BOT_BOARD_POLL_MS=0 to turn the board watch off.');
  }
  const stateFile = env.BOT_BOARD_STATE || `${env.HOME ?? '.'}/.gjt-bot-ian/board-seen.json`;
  return { url, pollMs, user, stateFile, ...(env.WORKG_PROFILE ? { profile: env.WORKG_PROFILE } : {}) };
}

// Both consumers use only the bound host when a profile is configured.
// An old board URL must neither prevent startup nor act as a fallback.
export function boardUrl(env: Record<string, string | undefined>): string {
  if (env.WORKG_PROFILE) return '';
  const url = (env.PWUI_URL || DEFAULT_URL).replace(/\/+$/, '');
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new Error('PWUI_URL must be the address of the board, such as http://127.0.0.1:4517.'); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('PWUI_URL must start with http:// or https://.');
  }
  return url;
}

const oldKey = (item: BoardItem) => `${item.projectId}/${item.id}:${item.kind}`;

const keyOf = (item: BoardItem) => item.attentionId || oldKey(item);

function isItem(value: unknown): value is BoardItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return ['projectId', 'project', 'id', 'title', 'kind', 'path'].every((key) => typeof item[key] === 'string')
    && (item.pullRequest === null || typeof item.pullRequest === 'string');
}

// The cards in `items` that were not waiting on the user the last time the
// board was asked. A card that stopped needing them and needs them again (a
// second review, say) is new again.
export function newItems(seen: ReadonlySet<string>, items: readonly BoardItem[]): BoardItem[] {
  return items.filter((item) => ALERTS.has(item.kind) && !seen.has(keyOf(item)));
}

function short(text: string, limit: number) {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > limit ? chars.slice(0, limit - 1).join('').trimEnd() + '…' : chars.join('');
}

// The linked pull request is authoritative. No review text, question,
// tool output or follow-up instructions belong in a Slack notification.
function taskName(item: BoardItem): string {
  const pr = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i.exec(item.pullRequest ?? '');
  const title = pr && (item.kind.startsWith('review-') || /^review\b/i.test(item.title))
    ? short(`Review ${pr[1]}#${pr[2]}`, 120)
    : short(item.title.split(/[\r\n]/, 1)[0]!.replace(
      /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:pull|issues)\/([1-9]\d*)\b/gi, '$1#$2',
    ), 84);
  const id = short(item.id, 40);
  return title && title !== id ? `${title} (${id})` : id;
}

export function formatItems(items: readonly BoardItem[], boardUrl: string): string {
  const lines: string[] = [];
  for (const item of items.slice(0, MAX_TASKS)) {
    lines.push((items.length > 1 ? '• ' : '') + taskName(item));
    // Legacy board replies still use the card URL to find the target.
    if (!item.attentionId && item.path && boardUrl) lines.push(short(`${boardUrl}/${item.path}`, 150));
  }
  if (items.length > MAX_TASKS) lines.push(`…and ${items.length - MAX_TASKS} more`);
  return 'The board needs you:' + (items.length > 1 ? '\n' : ' ') + lines.join('\n');
}

function escapeSlack(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function loadSeen(file: string): Set<string> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const keys = parsed && typeof parsed === 'object' ? (parsed as { keys?: unknown }).keys : undefined;
    return Array.isArray(keys) ? new Set(keys.filter((key): key is string => typeof key === 'string')) : null;
  } catch {
    return null;
  }
}

function saveSeen(file: string, seen: ReadonlySet<string>) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ keys: [...seen].sort() }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

// One watcher. `poll` asks the board once; `start` keeps asking.
export function createBoardWatch({ config, client, fetch: fetchFn = fetch, log = console.log }: BoardWatchOptions) {
  // What already needed the user at the last look. Null until there has been
  // a first look ever: that one only takes stock, or starting the bot would
  // announce everything the user has known about for days.
  let seen = loadSeen(config.stateFile);
  let reachable: boolean | null = null;
  let timer: NodeJS.Timeout | null = null;
  let busy = false;

  async function ask(): Promise<BoardItem[]> {
    if (config.profile) return (await workgraph(config.profile, fetchFn)).attention();
    const res = await fetchFn(`${config.url}/api/attention`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body: unknown = await res.json();
    if (!Array.isArray(body)) throw new Error('unexpected reply');
    return body.filter(isItem);
  }

  async function send(text: string) {
    const dm = await client.conversations.open({ users: config.user });
    const channel = dm.channel?.id ?? '';
    if (!dm.ok || !/^D[A-Z0-9]+$/.test(channel)) throw new Error('DM unavailable');
    const message = await client.chat.postMessage({
      channel,
      text: escapeSlack(text),
      blocks: [{ type: 'section', text: { type: 'plain_text', text, emoji: false } }],
      mrkdwn: false,
      parse: 'none',
      link_names: false,
      unfurl_links: false,
      unfurl_media: false,
    });
    if (!message.ok || !message.ts) throw new Error('Delivery not confirmed');
  }

  // Returns how many cards were announced.
  async function poll(): Promise<number> {
    if (busy) return 0;
    busy = true;
    try {
      let items: BoardItem[];
      try {
        items = await ask();
      } catch {
        // A board that is down says nothing about its cards: keep what was
        // seen, and say so once rather than every minute.
        if (reachable !== false) log(`[board] unreachable at ${config.profile ? 'workgraphd' : config.url}`);
        reachable = false;
        return 0;
      }
      if (reachable === false) log(`[board] reachable again at ${config.profile ? 'workgraphd' : config.url}`);
      reachable = true;

      const current = new Set(items.filter((item) => ALERTS.has(item.kind)).map(keyOf));
      if (seen === null) {
        seen = current;
        saveSeen(config.stateFile, seen);
        log(`[board] watching ${config.profile ? 'workgraphd' : config.url}; ${current.size} card(s) already need attention`);
        return 0;
      }
      // Translate each still-visible legacy key once at handover.
      for (const item of items) {
        if (item.attentionId && seen.has(oldKey(item))) seen.add(item.attentionId);
      }
      const fresh = newItems(seen, items);
      if (fresh.length > 0) {
        try {
          await send(formatItems(fresh, config.url));
        } catch {
          // Not marked as seen, so the next look tries again. Never log the
          // error itself: SDK errors can carry request data.
          log('[board] notification.error');
          return 0;
        }
        log(`[board] notification.sent (${fresh.length})`);
      }
      seen = current;
      saveSeen(config.stateFile, seen);
      return fresh.length;
    } finally {
      busy = false;
    }
  }

  return {
    poll,
    start() {
      if (timer) return;
      void poll();
      timer = setInterval(() => void poll(), config.pollMs);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
