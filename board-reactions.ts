import { IntakeError, workgraph, type ReactionIntent } from './workgraph-v1.ts';
import type { webApi } from '@slack/bolt';
import { boardUrl } from './board-watch.ts';
import { emojiName } from './emoji.ts';

// Only the legacy dashboard supports an optional acknowledgment.

export interface BoardReactionsConfig {
  profile?: string;
  url: string;
  // Emoji names as Slack sends them, without colons. Null means that emoji is
  // not set, so that kind of request is not accepted.
  review: string | null;
  work: string | null;
  ack?: string;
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
  conversations?: Pick<webApi.WebClient['conversations'], 'replies'>;
  reactions: Partial<Pick<webApi.WebClient['reactions'], 'add' | 'get'>>;
}

export interface BoardReactionsOptions {
  config: BoardReactionsConfig;
  allowedUsers: ReadonlySet<string>;
  client: ReactionClient;
  fetch?: typeof fetch;
  preview?: boolean;
  log?: (line: string) => void;
}

export type ReactionOutcome = 'ignored' | 'refused' | 'imported' | 'preview';

const ASK_TIMEOUT_MS = 10_000;
// The board resolves every link through gh before it answers.
const IMPORT_TIMEOUT_MS = 60_000;

// What the board is told to do with a pull request that gets the work emoji.
// A pull request becomes a review card unless the import carries
// instructions, and a run merges or comments only when told so in words.
export const PULL_REQUEST_WORK =
  'Review this pull request, address the findings locally and run the checks. Keep changes local for independent review. Do not push, publish, approve, merge or comment.';

// There are no default emoji. An emoji is accepted only when the user has
// named it; with neither named, this returns null and the bot hears no
// reactions.
export function boardReactionsConfig(env: Record<string, string | undefined>): BoardReactionsConfig | null {
  const review = emojiName(env, 'BOT_BOARD_REVIEW_EMOJI') ?? null;
  const work = emojiName(env, 'BOT_BOARD_WORK_EMOJI') ?? null;
  if (review === null && work === null) return null;
  if (review === work) throw new Error('BOT_BOARD_REVIEW_EMOJI and BOT_BOARD_WORK_EMOJI must name different emoji.');
  const ack = !env.WORKG_PROFILE && emojiName(env, 'BOT_BOARD_ACK_EMOJI');
  return { url: boardUrl(env), review, work, ...(ack ? { ack } : {}), ...(env.WORKG_PROFILE ? { profile: env.WORKG_PROFILE } : {}) };
}

// A GitHub issue or pull request link, as written in the message.
export interface GithubLink {
  url: string;
  repo: string;
  kind: 'issues' | 'pull';
}

const GITHUB_LINK = /(?:^|[\s<"('\[])https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(issues|pull)\/([1-9]\d*)(?=[\s"'>|#?/,!)\]]|\.(?=\s|$)|$)/g;

function* strings(value: unknown): Generator<string> {
  if (typeof value === 'string') yield value;
  else if (value && typeof value === 'object')
    for (const entry of Object.values(value)) yield* strings(entry);
}

// Every GitHub issue and pull request link in a message, in order, once each.
// Check each string separately to preserve delimiters in Slack markdown and
// avoid treating a query parameter or a partial PR number as a target.
export function githubLinks(message: unknown): GithubLink[] {
  const seen = new Set<string>();
  const links: GithubLink[] = [];
  for (const value of strings(message)) {
    for (const match of value.matchAll(GITHUB_LINK)) {
      const [, owner, repo, kind, number] = match;
      const url = `https://github.com/${owner}/${repo}/${kind}/${number}`;
      if (seen.has(url)) continue;
      seen.add(url);
      links.push({ url, repo: repo!, kind: kind as GithubLink['kind'] });
    }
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

type Message = { ts?: string; user?: string; bot_id?: string; text?: string; blocks?: unknown[]; attachments?: { title_link?: string; from_url?: string }[] };

// Prefer the text the operator reacted to. A GitHub unfurl can contain a
// dozen unrelated links. Only use visible rich links and attachment titles
// as fallbacks, never metadata, thread parents, replies or unfurl bodies.
export function reactionIntent(message: Message, mode: 'work' | 'review', user: string): ReactionIntent {
  const text = message.text?.trim() || '';
  const visible: string[] = [];
  function visit(value: any) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) return value.forEach(visit);
    if (typeof value.url === 'string' && value.type === 'link') {
      visible.push(value.url);
      return; // A link label can itself contain a different PR URL.
    }
    if (typeof value.text === 'string') visible.push(value.text);
    else visit(value.text);
    visit(value.elements);
    visit(value.fields);
  }
  visit(message.blocks);
  const direct = githubLinks([text, ...visible].map((s) => s.replace(/<([^>|\n]+)\|[^>\n]*>/g, '<$1>')));
  const links = direct.length ? direct : githubLinks(message.attachments?.map((a) => a.title_link || a.from_url));
  const candidates = links.filter((link) => mode === 'work' || link.kind === 'pull');
  const distinct = new Map<string, string>();
  for (const { url } of candidates)
    if (!distinct.has(url.toLowerCase())) distinct.set(url.toLowerCase(), url);
  if (distinct.size > 1) {
    if (mode === 'work') throw new IntakeError('several targets. React to a message with one link');
    if (distinct.size > 20) throw new IntakeError('review up to 20 PRs per reaction');
    return { kind: 'review-batch', urls: [...distinct.values()] };
  }
  const target = candidates[0];
  if (mode === 'review') {
    if (!target) throw new IntakeError('no pull request link');
    return { kind: 'review', url: target.url };
  }
  if (target) return { kind: 'work', url: target.url, instructions: target.kind === 'pull' ? PULL_REQUEST_WORK : undefined };
  if (!text || text.length > 12000 || /https?:\/\/github\.com\//i.test(text)) throw new IntakeError('expected a task or one exact GitHub issue or PR URL');
  // A third party cannot turn an otherwise tool-free request into local
  // edits just by putting a project name at the front of their message.
  const readOnly = message.user !== user || !!message.bot_id;
  const prefix = readOnly ? undefined : /^([\w.-]+(?:\/[\w.-]+)?):\s+([\s\S]+)$/.exec(text);
  return { kind: 'message', text, repo: prefix?.[1], description: prefix?.[2]?.trim(), readOnly };
}

export function createBoardReactions({ config, allowedUsers, client, fetch: fetchFn = fetch, log = console.log, preview = false }: BoardReactionsOptions) {
  if (preview && !config.profile) throw new Error('A preview needs WORKG_PROFILE.');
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
    if (config.profile || !config.ack) return;
    try {
      await client.reactions.add?.({ channel, timestamp, name: config.ack });
    } catch (caught) {
      // A second delivery can find an existing acknowledgment.
      const err = caught as Error & { data?: { error?: string } };
      if (err.data?.error !== 'already_reacted') log('[board] reaction.ack.error');
    }
  }

  // One reaction. Anything that is not a request from an allowed user with
  // the review or work emoji is ignored without a word.
  async function handle(event: ReactionEvent): Promise<ReactionOutcome> {
    if (event.item?.type !== 'message' || !allowedUsers.has(event.user)) return 'ignored';
    const mode = event.reaction === config.review ? 'review' : event.reaction === config.work ? 'work' : null;
    if (!mode) return 'ignored';
    const { channel, ts } = event.item;

    const refuse = (reason: string): ReactionOutcome => {
      log(`[board] reaction.refused (${reason})`);
      return 'refused';
    };

    let message: Message | undefined;
    try {
      if (client.reactions?.get) {
        const res = await client.reactions.get({ channel, timestamp: ts });
        if (res.ok && (!res.channel || res.channel === channel)) message = res.message as Message;
      } else {
        const res = await client.conversations?.replies({ channel, ts, limit: 1 });
        message = res?.messages?.find((one) => one.ts === ts) as Message | undefined;
      }
    } catch (error) {
      const code = (error as { data?: { error?: string } })?.data?.error;
      return refuse(code && ['missing_scope', 'channel_not_found', 'not_in_channel', 'ratelimited'].includes(code)
        ? 'message not readable · ' + code : 'message not readable');
    }
    if (!message || message.ts !== ts) return refuse('message not readable');

    if (config.profile) {
      try {
        const intent = reactionIntent(message, mode, event.user);
        const operator = await workgraph(config.profile, fetchFn);
        const delivery = JSON.stringify([channel, ts, event.user, event.reaction, event.event_ts]);
        log('[workgraph] ' + mode + ' · ' + await operator.react(intent, delivery, preview));
        return preview ? 'preview' : 'imported';
      } catch (e) {
        return refuse(e instanceof IntakeError ? e.message : 'Workgraph profile unavailable or intake unconfirmed. Check the host.');
      }
    }

    // The review emoji is about pull requests: an issue cannot be a review
    // card. The work emoji takes both.
    const links = githubLinks(message).filter((link) => mode === 'work' || link.kind === 'pull');
    if (links.length === 0) return refuse(mode === 'review' ? 'no pull request link' : 'no issue or pull request link');

    let known: Project[];
    try {
      known = await projects();
    } catch {
      return refuse(config.profile ? 'Workgraph profile unavailable' : `board unreachable at ${config.url}`);
    }
    // Everything or nothing: a link whose repo is not on the board stops the
    // rest, so an acknowledgment always covers the whole message.
    const groups = new Map<string, { project: Project; urls: string[]; pulls: boolean }>();
    for (const link of links) {
      const project = projectFor(known, link.repo);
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
        objection = await importLinks(project, urls, instructions);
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
