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
  githubRepository?: string;
}
interface Snapshot {
  hostId: string;
  projects: Project[];
  issues: Array<{
    task?: { state: string };
    target: { projectId: string; issueId: string };
    title: string;
    attention?: { attentionId: string; kind: string; summary: string };
    pullRequest?: { url: string };
  }>;
}

export async function workgraph(profilePath: string, fetchFn: typeof fetch) {
  const { hostId, endpoint, tokenPath } = JSON.parse(readPrivate(profilePath));
  if (!/^http:\/\/127\.0\.0\.1:\d+\/api\/v1$/.test(endpoint) || !hostId) throw Error('Invalid local Workgraph profile');
  const token = readPrivate(tokenPath);
  async function request(route: string, payload?: object) {
    const response = await fetchFn(endpoint + route, {
      method: payload ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'x-workgraph-client': 'slack', 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      body: payload ? JSON.stringify(payload) : undefined,
    });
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
          next: attention.summary,
          detail: null,
          pullRequest: pullRequest?.url ?? null,
          attentionId: attention.attentionId,
          path: 'workg show ' + p.id + '/' + target.issueId,
        },
      ];
    });
  }
  async function importLinks(projectId: string, urls: string[], instructions: string | null, delivery: string) {
    if (!meta.commands?.includes('import')) throw Error('Imports unavailable');
    const commandId = deliveryId(hostId, 'slack-reaction', delivery, projectId);
    const action = { kind: 'import', projectId, urls, ...(instructions ? { instructions } : {}) };
    let receipt = await request('/commands', { hostId, commandId, action });
    for (let n = 0; receipt.state === 'pending' && n < 20; n++) {
      await wait(1000);
      receipt = await request('/commands/' + commandId);
    }
    if (receipt.commandId !== commandId || receipt.state !== 'applied') throw Error('Workgraph intake unconfirmed');
  }
  return { projects, attention, importLinks };
}
