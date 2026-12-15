import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { workgraph } from '../workgraph-v1.ts';
import { boardReactionsConfig, createBoardReactions } from '../board-reactions.ts';
import { boardWatchConfig, createBoardWatch, formatItems, newItems } from '../board-watch.ts';

test('a migrated watcher and reaction handler ignore the old URL even if the profile is offline', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { HOME: dir, PWUI_URL: 'retired', WORKG_PROFILE: join(dir, 'absent.json'), BOT_BOARD_REVIEW_EMOJI: 'memo' };
  const allowedUsers = new Set(['UDEMO']);
  const watcher = boardWatchConfig(env, allowedUsers);
  const reactions = boardReactionsConfig(env);
  assert.ok(watcher && reactions);
  for (const config of [watcher, reactions]) {
    assert.equal(config.profile, env.WORKG_PROFILE);
    assert.equal(config.url, '');
  }
  let calls = 0;
  const fetch: typeof globalThis.fetch = async () => { calls++; throw Error('Unexpected legacy request'); };
  const logs: string[] = [];
  const log = (line: string) => logs.push(line);
  const client: any = {
    conversations: { replies: async () => ({ messages: [{ ts: '1', text: 'https://github.com/example/demo/pull/1' }] }) },
  };
  const watch = createBoardWatch({ config: watcher, fetch, client, log });
  assert.equal(await watch.poll(), 0);
  const handler = createBoardReactions({ config: reactions, fetch, client, allowedUsers, log });
  assert.equal(await handler.handle({ user: 'UDEMO', reaction: 'memo', item: { type: 'message', channel: 'C', ts: '1' } }), 'refused');
  assert.equal(calls, 0);
  assert.match(logs.join(' '), /unreachable at workgraphd/);
  assert.match(logs.join(' '), /Workgraph profile unavailable/);
});

test('v1 uses the bound host, exact repository, stable Slack IDs and new decision identities', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bot-workgraph-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profile = join(dir, 'profile.json'),
    tokenPath = join(dir, 'token');
  const endpoint = 'http://127.0.0.1:4517/api/v1';
  writeFileSync(tokenPath, 'fake-token', { mode: 0o600 });
  writeFileSync(profile, JSON.stringify({ hostId: 'h', tokenPath, endpoint }), { mode: 0o600 });
  let hostId = 'h',
    attentionId = 'decision-1';
  let hostTask = false;
  const ids: string[] = [];
  const request: typeof fetch = async (url, init) => {
    assert.equal(init?.redirect, 'error');
    assert.equal((init?.headers as Record<string, string>)['x-workgraph-client'], 'slack');
    assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer fake-token');
    if (url === endpoint + '/meta') return Response.json({ hostId, apiMajor: 1, commands: ['review'] });
    if (String(url).startsWith(endpoint + '/commands/')) return new Response(null, { status: 404 });
    if (url === endpoint + '/task-plans')
      return Response.json({ hostId, choices: [{ action: { projectId: 'p', kind: 'review',
        url: 'https://github.com/owner/demo/pull/12', headSha: 'a'.repeat(40) } }] });
    if (url === endpoint + '/work')
      return Response.json({
        hostId,
        projects: [{ projectId: 'p', name: 'demo', githubRepository: 'owner/demo' }],
        issues: [
          {
            target: { projectId: hostTask ? 'tasks' : 'p', issueId: 'i' },
            ...(hostTask ? { task: { state: 'decision' } } : {}),
            title: 'Demo',
            attention: { kind: 'decision', summary: 'Proceed?', attentionId },
          },
        ],
      });
    assert.equal(url, endpoint + '/commands');
    const c = JSON.parse(String(init?.body));
    ids.push(c.commandId);
    assert.equal(c.action.projectId, 'p');
    assert.equal(c.action.kind, 'review');
    return Response.json({ hostId, commandId: c.commandId, state: 'applied' });
  };
  let owner = 'owner';
  const client: any = {
    conversations: {
      replies: async () => ({ messages: [{ ts: '1', text: 'https://github.com/' + owner + '/demo/pull/12' }] }),
    },
    reactions: { add: async () => ({ ok: true }) },
  };
  const handler = createBoardReactions({
    config: { profile, url: endpoint, review: 'memo', work: 'hammer' },
    fetch: request,
    allowedUsers: new Set(['u']),
    client,
    log: () => {},
  });
  const event = { user: 'u', reaction: 'memo', item: { type: 'message', channel: 'C', ts: '1' }, event_ts: '2' };
  assert.equal(await handler.handle(event), 'imported');
  assert.equal(await handler.handle(event), 'imported');
  assert.equal(ids[0], ids[1]);
  assert.equal(await handler.handle({ ...event, event_ts: '3' }), 'imported');
  assert.notEqual(ids[0], ids[2]);
  owner = 'wrong';
  assert.equal(await handler.handle({ ...event, event_ts: '4' }), 'refused');
  const rows = (await workgraph(profile, request)).attention();
  assert.equal(formatItems(rows, endpoint), 'The board needs you: Demo (i)');
  assert.doesNotMatch(JSON.stringify(rows), /Proceed\?|workg show/);
  attentionId = 'decision-2';
  assert.equal(newItems(new Set(['decision-1']), (await workgraph(profile, request)).attention()).length, 1);
  hostTask = true;
  const task = (await workgraph(profile, request)).attention();
  assert.equal(formatItems(task, endpoint), 'The board needs you: Demo (i)');
  hostId = 'other';
  await assert.rejects(workgraph(profile, request), /Host changed/);
});
