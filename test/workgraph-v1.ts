import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { workgraph } from '../workgraph-v1.ts';
import { createBoardReactions } from '../board-reactions.ts';
import { formatItems, newItems } from '../board-watch.ts';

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
  const ids: string[] = [];
  const request: typeof fetch = async (url, init) => {
    assert.equal(init?.redirect, 'error');
    assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer fake-token');
    if (url === endpoint + '/meta') return Response.json({ hostId, apiMajor: 1, commands: ['import'] });
    if (url === endpoint + '/work')
      return Response.json({
        hostId,
        projects: [{ projectId: 'p', name: 'demo', githubRepository: 'owner/demo' }],
        issues: [
          {
            target: { projectId: 'p', issueId: 'i' },
            title: 'Demo',
            attention: { kind: 'decision', summary: 'Proceed?', attentionId },
          },
        ],
      });
    assert.equal(url, endpoint + '/commands');
    const c = JSON.parse(String(init?.body));
    ids.push(c.commandId);
    assert.equal(c.action.projectId, 'p');
    assert.equal(c.action.kind, 'import');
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
  assert.equal(await handler.handle(event), 'refused');
  const rows = (await workgraph(profile, request)).attention();
  assert.match(formatItems(rows, endpoint), /workg show p\/i/);
  assert.doesNotMatch(formatItems(rows, endpoint), /127\.0\.0\.1/);
  attentionId = 'decision-2';
  assert.equal(newItems(new Set(['decision-1']), (await workgraph(profile, request)).attention()).length, 1);
  hostId = 'other';
  await assert.rejects(workgraph(profile, request), /Host changed/);
});
