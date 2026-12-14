import { workgraph } from './workgraph-v1.ts';
import type { webApi } from '@slack/bolt';
import { boardUrl } from './board-watch.ts';

// An emoji on a Slack message puts what the message links to on the board.
// One emoji asks for a review card, the other for work. The bot posts nothing:
// it adds a thumbs up to the message once the board has the cards. No thumbs
// up means the board did not take them, and the bot's log says why.
//
// The board is told, never asked to tell: the bot picks the links and the
// repo, and sends them through the same import endpoint the board-import
// skill uses, so a link that already has a card is skipped there.

export interface BoardReactionsConfig {
  profile?: string;
  url: string;
  // Emoji names as Slack sends them, without colons. Null means that emoji is
  // not set, so that kind of request is not accepted.
  review: string | null;
  work: string | null;
}

// The fields of a reaction_added event that matter here.
export interface ReactionEvent {
  event_ts?: string;
  user: string;
  reaction: string;
  item: { type: string; channel: string; ts: string };
}

// The two Slack methods a reaction needs; tests substitute their own.
export interface ReactionClient {
  conversations: Pick<webApi.WebClient['conversations'], 'replies'>;
  reactions: Pick<webApi.WebClient['reactions'], 'add'>;
}

export interface BoardReactionsOptions {
  config: BoardReactionsConfig;
  allowedUsers: ReadonlySet<string>;
  client: ReactionClient;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

export type ReactionOutcome = 'ignored' | 'refused' | 'imported';

const ACK = '+1';
const ASK_TIMEOUT_MS = 10_000;
// The board resolves every link through gh before it answers.
const IMPORT_TIMEOUT_MS = 60_000;

// What the board is told to do with a pull request that gets the work emoji.
// A pull request becomes a review card unless the import carries
// instructions, and a run merges or comments only when told so in words.
export const PULL_REQUEST_WORK =
  'Review this pull request, fix what the review finds, and keep its checks green. Do not merge it and do not comment on it.';

// Slack emoji names: lowercase letters, digits, and a few marks, such as
// "memo", "+1", or "heavy_check_mark".
const EMOJI_NAME = /^[a-z0-9_+-]+$/;

// There are no default emoji. An emoji is accepted only when the user has
// named it; with neither named, this returns null and the bot hears no
// reactions.
export function boardReactionsConfig(env: Record<string, string | undefined>): BoardReactionsConfig | null {
  const review = emojiName(env.BOT_BOARD_REVIEW_EMOJI, 'BOT_BOARD_REVIEW_EMOJI');
  const work = emojiName(env.BOT_BOARD_WORK_EMOJI, 'BOT_BOARD_WORK_EMOJI');
  if (review === null && work === null) return null;
  if (review === work) throw new Error('BOT_BOARD_REVIEW_EMOJI and BOT_BOARD_WORK_EMOJI must name different emoji.');
  return { url: boardUrl(env), review, work, ...(env.WORKG_PROFILE ? { profile: env.WORKG_PROFILE } : {}) };
}

function emojiName(raw: string | undefined, name: string): string | null {
  const value = (raw ?? '').trim().replace(/^:|:$/g, '');
  if (value === '') return null;
  if (!EMOJI_NAME.test(value)) throw new Error(`${name} must be an emoji name such as memo, without colons.`);
  return value;
}

// A GitHub issue or pull request link, as written in the message.
export interface GithubLink {
  url: string;
  repo: string;
  kind: 'issues' | 'pull';
}

const GITHUB_LINK = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(issues|pull)\/(\d+)/g;

// Every GitHub issue and pull request link in a message, in order, once each.
// The message is searched as JSON: a link can sit in the text, in a block, or
// in an attachment from the GitHub app, and all of those are strings in it.
export function githubLinks(message: unknown): GithubLink[] {
  const seen = new Set<string>();
  const links: GithubLink[] = [];
  for (const match of JSON.stringify(message ?? null).matchAll(GITHUB_LINK)) {
    const [, owner, repo, kind, number] = match;
    const url = `https://github.com/${owner}/${repo}/${kind}/${number}`;
    if (seen.has(url)) continue;
    seen.add(url);
    links.push({ url, repo: repo!, kind: kind as GithubLink['kind'] });
  }
  return links;
}

interface Project {
  repository?: string;
  id: string;
  name: string;
}

function isProject(value: unknown): value is Project {
  if (!value || typeof value !== 'object') return false;
  const project = value as Record<string, unknown>;
  return typeof project.id === 'string' && typeof project.name === 'string';
}

// The board project for a repo name: an exact match, or else the one
// case-insensitive match. Null when there is none, or more than one.
export function projectFor(projects: readonly Project[], repo: string): Project | null {
  const exact = projects.filter((project) => project.name === repo);
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) return null;
  const loose = projects.filter((project) => project.name.toLowerCase() === repo.toLowerCase());
  return loose.length === 1 ? loose[0]! : null;
}

function clip(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function createBoardReactions({ config, allowedUsers, client, fetch: fetchFn = fetch, log = console.log }: BoardReactionsOptions) {
  async function projects(): Promise<Project[]> {
    const res = await fetchFn(`${config.url}/api/projects`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(ASK_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body: unknown = await res.json();
    if (!Array.isArray(body)) throw new Error('unexpected reply');
    return body.filter(isProject);
  }

  // One import per project. Returns the board's objection, or null.
  async function importLinks(project: Project, urls: string[], instructions: string | null): Promise<string | null> {
    const res = await fetchFn(`${config.url}/api/projects/${encodeURIComponent(project.id)}/import`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ urls, ...(instructions ? { instructions } : {}) }),
      signal: AbortSignal.timeout(IMPORT_TIMEOUT_MS),
    });
    const body: unknown = await res.json().catch(() => null);
    const reply = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
    if (typeof reply.error === 'string') return reply.error;
    if (!res.ok) return `HTTP ${res.status}`;
    const created = Array.isArray(reply.created) ? reply.created.length : 0;
    const skipped = Array.isArray(reply.skipped) ? reply.skipped.length : 0;
    log(`[board] reaction.imported ${project.name}: ${created} created, ${skipped} already there`);
    return null;
  }

  async function acknowledge(channel: string, timestamp: string) {
    try {
      await client.reactions.add({ channel, timestamp, name: ACK });
    } catch (caught) {
      // A second delivery of the same event finds the thumbs up in place.
      const err = caught as Error & { data?: { error?: string } };
      if (err.data?.error !== 'already_reacted') log('[board] reaction.ack.error');
    }
  }

  // One reaction. Anything that is not a request from an allowed user with
  // the review or work emoji is ignored without a word.
  async function handle(event: ReactionEvent): Promise<ReactionOutcome> {
    if (event.item.type !== 'message' || !allowedUsers.has(event.user)) return 'ignored';
    const mode = event.reaction === config.review ? 'review' : event.reaction === config.work ? 'work' : null;
    if (!mode) return 'ignored';
    const { channel, ts } = event.item;

    const refuse = (reason: string): ReactionOutcome => {
      log(`[board] reaction.refused (${reason})`);
      return 'refused';
    };

    let message: unknown;
    try {
      const res = await client.conversations.replies({ channel, ts, limit: 1 });
      message = res.messages?.find((one) => one.ts === ts);
    } catch {
      return refuse('message not readable');
    }
    if (!message) return refuse('message not readable');

    // The review emoji is about pull requests: an issue cannot be a review
    // card. The work emoji takes both.
    const links = githubLinks(message).filter((link) => mode === 'work' || link.kind === 'pull');
    if (links.length === 0) return refuse(mode === 'review' ? 'no pull request link' : 'no issue or pull request link');

    let known: Project[];
    let operator: Awaited<ReturnType<typeof workgraph>> | undefined;
    try {
      if (config.profile) operator = await workgraph(config.profile, fetchFn);
      known = operator ? operator.projects : await projects();
    } catch {
      return refuse(config.profile ? 'Workgraph profile unavailable' : `board unreachable at ${config.url}`);
    }
    // Everything or nothing: a link whose repo is not on the board stops the
    // rest, so a thumbs up never means "some of them".
    const groups = new Map<string, { project: Project; urls: string[]; pulls: boolean }>();
    for (const link of links) {
      const repo = link.url.split('/').slice(3, 5).join('/').toLowerCase();
      const exact = known.filter(p => p.repository?.toLowerCase() === repo);
      const project = operator ? (exact.length === 1 ? exact[0] : null) : projectFor(known, link.repo);
      if (!project) return refuse(`no board project named ${link.repo}`);
      const group = groups.get(project.id) ?? { project, urls: [], pulls: false };
      group.urls.push(link.url);
      group.pulls ||= link.kind === 'pull';
      groups.set(project.id, group);
    }

    for (const { project, urls, pulls } of groups.values()) {
      let objection: string | null;
      try {
        const instructions = mode === 'work' && pulls ? PULL_REQUEST_WORK : null;
        if (operator) {
          const delivery = JSON.stringify([channel, ts, event.user, event.reaction, event.event_ts]);
          await operator.importLinks(project.id, urls, instructions, delivery);
          objection = null;
        } else {
          objection = await importLinks(project, urls, instructions);
        }
      } catch {
        objection = config.profile ? 'Workgraph intake unconfirmed. Check the receipt.' : `board unreachable at ${config.url}`;
      }
      if (objection) return refuse(`${project.name}: ${clip(objection, 200)}`);
    }

    await acknowledge(channel, ts);
    return 'imported';
  }

  return { handle };
}
