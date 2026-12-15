import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import type { BoardItem } from './board-watch.ts';

// Every retry of the same Slack delivery and operation has the same UUID.
// Thread IDs alone are shared by multiple messages and cannot deduplicate work.
export function deliveryId(...parts: string[]): string {
  const bytes = createHash('sha256').update(JSON.stringify(parts)).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return bytes.toString('hex', 0, 16).replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}

function readPrivate(file: string): string {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077) throw Error('Unsafe Workgraph profile');
  return readFileSync(file, 'utf8').trim();
}
interface Project {
  projectId: string;
  name: string;
  stale: boolean;
  autoPaused?: boolean;
  githubRepository?: string;
}
interface Snapshot {
  hostId: string;
  projects: Project[];
  issues: Array<{
    task?: { state: string };
    target: { projectId: string; issueId: string; version: string };
    actions: string[];
    title: string;
    attention?: { attentionId: string; kind: string };
    pullRequest?: { url: string; headSha?: string };
  }>;
}

export async function workgraph(profilePath: string, fetchFn: typeof fetch) {
  const { hostId, endpoint, tokenPath } = JSON.parse(readPrivate(profilePath));
  if (!/^http:\/\/127\.0\.0\.1:\d+\/api\/v1$/.test(endpoint) || !hostId) throw Error('Invalid local Workgraph profile');
  const token = readPrivate(tokenPath);
  async function request(route: string, payload?: object, allowMissing = false) {
    const response = await fetchFn(endpoint + route, {
      method: payload ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'x-workgraph-client': 'slack', 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(route === '/task-plans' ? 35000 : 12000),
      body: payload ? JSON.stringify(payload) : undefined,
    });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw Error('Workgraph request failed ' + response.status);
    const result = await response.json();
    if (result.hostId !== hostId) throw Error('Host changed');
    return result;
  }
  const meta = await request('/meta');
  if (meta.apiMajor !== 1) throw Error('Unsupported workgraphd version');
  const snapshot: Snapshot = await request('/work');
  const projects = snapshot.projects
    .filter((p) => !p.stale)
    .map((p) => ({ id: p.projectId, name: p.name, repository: p.githubRepository }));
  function attention(): BoardItem[] {
    if (snapshot.projects.some((p) => p.stale)) throw Error('Preserve seen state until stores recover');
    return snapshot.issues.flatMap(({ target, title, attention, pullRequest, task }) => {
      if (!attention) return [];
      const p = task && target.projectId === 'tasks' ? { id: 'tasks', name: 'Tasks' } : projects.find((p) => p.id === target.projectId);
      if (!p || !attention.attentionId) throw Error('Unbound attention item');
      return [
        {
          projectId: p.id,
          project: p.name,
          id: target.issueId,
          title,
          kind: attention.kind,
          pullRequest: pullRequest?.url ?? null,
          attentionId: attention.attentionId,
        },
      ];
    });
  }
  // The host resolves one exact URL and binds any named checkout to the review.
  // Never send the surrounding Slack conversation to an agent.
  async function planPull(url: string, projectId?: string) {
    const { choices } = await request('/task-plans', { hostId, description: 'review ' + url });
    const action = choices?.[0]?.action;
    if (choices?.length !== 1 || action?.kind !== 'review' || action.projectId !== (projectId ?? 'tasks') ||
        action.url?.toLowerCase() !== url.toLowerCase() || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(action.headSha))
      throw new IntakeError('no unique open PR on this host');
    return action;
  }
  function projectForRepo(repo: string, required: boolean) {
    const matching = snapshot.projects.filter((p) => p.githubRepository?.toLowerCase() === repo.toLowerCase());
    if (matching.length > 1 || matching[0]?.stale || (required && !matching.length))
      throw new IntakeError('no unique available subscription for work');
    return matching[0];
  }
  async function plan(intent: ReactionIntent) {
    if (intent.kind === 'message') {
      const matches = snapshot.projects.filter((p) =>
        intent.repo && [p.name, p.githubRepository].some((s) => s?.toLowerCase() === intent.repo?.toLowerCase()));
      const p = matches[0];
      if (p) {
        if (matches.length !== 1 || p.stale || p.autoPaused || !intent.description)
          throw new IntakeError('ambiguous or paused project, or missing instructions');
        return { kind: 'create', projectId: p.projectId, description: intent.description };
      }
      if (intent.repo?.includes('/')) throw new IntakeError('unknown subscription');
      const { choices } = await request('/task-plans', {
        hostId, description: intent.text, scratch: true, readOnly: intent.readOnly,
      });
      const action = choices?.[0]?.action;
      if (choices?.length !== 1 || action?.kind !== 'run' || action.paths?.length !== 0 ||
          action.projectId || action.description !== intent.text || action.mode !== (intent.readOnly ? 'inspect' : 'standalone'))
        throw new IntakeError('could not bind scratch workspace');
      return action;
    }
    if (intent.kind === 'review-batch') {
      if (!meta.commands?.includes('review-batch')) throw new IntakeError('update workgraphd to review multiple PRs');
      const { urls } = intent;
      const canonical = urls.map((url) => url.toLowerCase());
      if (urls.length < 2 || urls.length > 20 || new Set(canonical).size !== urls.length ||
          urls.some((url) => !/^https:\/\/github\.com\/[\w-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(url)))
        throw new IntakeError('invalid PR list');
      for (const url of urls) projectForRepo(url.split('/').slice(3, 5).join('/'), false);
      const description = 'review ' + urls.join('\n');
      const { choices } = await request('/task-plans', { hostId, description });
      const action = choices?.[0]?.action;
      if (choices?.length !== 1 || action?.kind !== 'review-batch' || action.description !== description ||
          !Array.isArray(action.items) || action.items.length !== urls.length ||
          action.items.some((item: any, i: number) => item?.url?.toLowerCase() !== canonical[i] ||
            !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(item.headSha) ||
            (item.after !== undefined && (!canonical.includes(item.after.toLowerCase()) || item.after === item.url))))
        throw new IntakeError('PR batch changed. Nothing queued');
      return action;
    }
    const { url } = intent;
    const repo = url.split('/').slice(3, 5).join('/');
    const p = projectForRepo(repo, intent.kind === 'work');
    if (intent.kind === 'review') return planPull(url, p?.projectId);
    if (!p || p.autoPaused) throw new IntakeError('project is paused');
    const projectId = p.projectId;
    if (intent.instructions) {
      const pr = await planPull(url, projectId);
      if (pr.target) {
        const existing = snapshot.issues.find((i) => i.target.projectId === projectId &&
          i.target.issueId === pr.target.issueId && i.target.version === pr.target.version);
        if (!existing?.actions.includes('review') || !existing.actions.includes('follow-up') ||
            existing.pullRequest?.url.toLowerCase() !== url.toLowerCase() ||
            (existing.pullRequest.headSha && existing.pullRequest.headSha !== pr.headSha))
          throw new IntakeError('PR is busy, changed or already in progress. Inspect in Workgraph');
        return { kind: 'follow-up', target: existing.target, instructions: intent.instructions };
      }
    }
    return { kind: 'import', projectId, urls: [url], instructions: intent.instructions };
  }
  async function react(intent: ReactionIntent, delivery: string, preview = false) {
    // Look up a replay before resolving a new PR head or a changed card version.
    const commandId = deliveryId(hostId, 'slack-intake', delivery);
    let receipt = preview ? null : await request('/commands/' + commandId, undefined, true);
    if (!receipt) {
      const action = await plan(intent);
      if (!meta.commands?.includes(action.kind)) throw new IntakeError('operation unavailable');
      if (preview) return 'preview ' + action.kind;
      receipt = await request('/commands', { hostId, commandId, action });
    }
    for (let n = 0; receipt.state === 'pending' && n < 20; n++) {
      await wait(1000);
      receipt = await request('/commands/' + commandId);
    }
    if (receipt.commandId !== commandId || receipt.state !== 'applied') throw new IntakeError('inspect workg command ' + commandId);
    const outcome = receipt.results?.at(-1)?.outcome;
    return (outcome === 'existing' ? 'already tracked' : 'accepted') + ' · workg command ' + commandId;
  }
  async function heartbeat(status: ReactionStatus) {
    if (meta.capabilities?.includes('slack-reactions'))
      await request('/slack/status', { hostId, ...status });
  }
  return { projects, attention, react, heartbeat };
}

export class IntakeError extends Error {}
export interface ReactionStatus {
  mode: 'live' | 'preview';
  review: string | null;
  work: string | null;
  last?: { at: string; action: 'review' | 'work'; outcome: 'accepted' | 'preview' | 'refused' };
}
export type ReactionIntent =
  | { kind: 'message'; repo?: string; description?: string; text: string; readOnly: boolean }
  | { kind: 'review'; url: string }
  | { kind: 'review-batch'; urls: string[] }
  | { kind: 'work'; url: string; instructions?: string };
