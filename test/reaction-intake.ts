import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PULL_REQUEST_WORK, boardReactionsConfig, createBoardReactions, reactionIntent } from '../board-reactions.ts';
import { localApiClient } from '../local-api.ts';

const pr = 'https://github.com/example/demo/pull/98';
const issue = 'https://github.com/example/demo/issues/7';
const project = { projectId: 'demo-id', name: 'demo', githubRepository: 'example/demo' };
const who = 'UME';
const headSha = 'a'.repeat(40);
const target = { projectId: project.projectId, issueId: 'i', version: 'v1' };
const event = { user: who, reaction: 'team_review', event_ts: '12', item: { type: 'message', ts: '11', channel: 'CD' } };
const work = { ...event, reaction: 'start-work' };

function fixture(t: TestContext, preview = false) {
  const dir = mkdtempSync(join(tmpdir(), 'reactions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profile = join(dir, 'profile.json'), tokenPath = join(dir, 'token');
  const endpoint = 'http://127.0.0.1:4517/api/v1';
  writeFileSync(profile, JSON.stringify({ endpoint, hostId: 'h', tokenPath }), { mode: 0o600 });
  writeFileSync(tokenPath, 'fake', { mode: 0o600 });
  const f = {
    message: { ts: '11', text: pr, user: who },
    plans: [] as any[], commands: [] as any[], logs: [] as string[], reads: [] as any[], writes: 0,
    projects: [project] as any[], issues: [] as any[],
    review: { projectId: project.projectId, kind: 'review', url: pr, headSha } as any,
  };
  const send = (data: object) => Response.json({ hostId: 'h', ...data });
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const route = String(url).slice(endpoint.length);
    if (route === '/meta') return send({ apiMajor: 1, commands: ['import', 'review', 'review-batch', 'create', 'run', 'follow-up'] });
    if (route === '/work') return send({ projects: f.projects, issues: f.issues });
    const receipt = (commandId: string) => send({ commandId, state: 'applied' });
    if (route.startsWith('/commands/')) {
      const c = f.commands.find((c) => route === '/commands/' + c.commandId);
      return c ? receipt(c.commandId) : new Response(null, { status: 404 });
    }
    const data = JSON.parse(String(init?.body));
    if (route === '/task-plans') {
      f.plans.push(data);
      const action = data.scratch ? {
        kind: 'run', description: data.description, paths: [], mode: data.readOnly ? 'inspect' : 'standalone', workspaceVersion: 'v',
      } : f.review;
      return send({ choices: [{ action }] });
    }
    assert.equal(route, '/commands');
    f.commands.push(data);
    return receipt(data.commandId);
  };
  const { handle } = createBoardReactions({
    config: boardReactionsConfig({
      WORKG_PROFILE: profile, BOT_BOARD_REVIEW_EMOJI: ':' + event.reaction + ':',
      BOT_BOARD_WORK_EMOJI: work.reaction, BOT_BOARD_ACK_EMOJI: 'received',
    })!,
    allowedUsers: new Set([who]), preview, fetch, log: (s) => f.logs.push(s),
    // Exercise the full bot's Slack client, replacing only its HTTP transport.
    client: localApiClient('test-only', { fetch: async (url, init) => {
      if (String(url) !== 'https://slack.com/api/reactions.get') {
        f.writes++;
        throw new Error('Unexpected Slack request');
      }
      const query = Object.fromEntries(new URLSearchParams(String(init?.body)));
      f.reads.push(query);
      return Response.json({ ok: true, type: 'message', channel: query.channel, message: f.message });
    } }),
  });
  t.after(() => assert.equal(f.writes, 0));
  return Object.assign(f, { handle });
}

test('private review reads the exact reply, pins the head and reuses its receipt after redelivery', async (t) => {
  const f = fixture(t);
  assert.equal(await f.handle(event), 'imported');
  assert.deepEqual(f.reads, [{ channel: 'CD', timestamp: '11' }]);
  assert.deepEqual(f.commands[0].action, f.review);
  f.review.headSha = 'b'.repeat(40);
  assert.equal(await f.handle(event), 'imported');
  assert.equal(f.plans.length, 1);
  assert.equal(f.commands.length, 1);
  f.message.ts = '10';
  assert.equal(await f.handle({ ...event, event_ts: '13' }), 'refused');
  assert.equal(f.commands.length, 1);
});

test('my reaction on a teammate’s channel reply reviews only the linked PR', async (t) => {
  const f = fixture(t);
  const item = { type: 'message', channel: 'CENGINEERING', ts: '1789000000.000200' };
  Object.assign(f.message, {
    user: 'UCOLLEAGUE', ts: item.ts, thread_ts: '1789000000.000100',
    text: 'Private context. Could someone check <' + pr + '|#98>?',
  });
  const reaction = { ...event, item, item_user: 'UCOLLEAGUE' };
  assert.equal(await f.handle(reaction), 'imported');
  assert.deepEqual(f.reads, [{ channel: item.channel, timestamp: item.ts }]);
  assert.deepEqual(f.plans, [{ hostId: 'h', description: 'review ' + pr }]);
  assert.deepEqual(f.commands[0].action, f.review);
  assert.doesNotMatch(JSON.stringify([f.commands, f.logs]), /Private context|UCOLLEAGUE|CENGINEERING/);
  const someoneElseReacted = { ...reaction, user: 'UCOLLEAGUE', item_user: who };
  assert.equal(await f.handle(someoneElseReacted), 'ignored');
  assert.equal(f.reads.length, 1);
  assert.equal(f.commands.length, 1);
});

test('a GitHub app post can be reviewed or worked on in place without an item_user or a mention', async (t) => {
  const f = fixture(t);
  const item = { type: 'message', channel: 'CENGINEERING', ts: '1789000000.000300' };
  Object.assign(f.message, {
    user: undefined, bot_id: 'BGITHUB', ts: item.ts, text: '',
    attachments: [{ title_link: pr, text: 'Related issue ' + issue }],
  });
  assert.equal(await f.handle({ ...event, item }), 'imported');
  assert.deepEqual(f.commands[0].action, f.review);
  assert.equal(await f.handle({ ...work, item, event_ts: '13' }), 'imported');
  assert.deepEqual(f.commands[1].action, { kind: 'import', projectId: project.projectId, urls: [pr], instructions: PULL_REQUEST_WORK });
  assert.equal(f.commands.length, 2);
});

test('other reactors and emoji cause no Slack reads or host actions', async (t) => {
  const f = fixture(t);
  assert.equal(await f.handle({ ...event, user: 'UOTHER' }), 'ignored');
  assert.equal(await f.handle({ ...event, reaction: 'memo' }), 'ignored');
  assert.equal(await f.handle({ ...event, reaction: 'eyes' }), 'ignored');
  assert.equal(await f.handle({ ...event, reaction: 'hammer_and_wrench' }), 'ignored');
  assert.equal(f.reads.length + f.commands.length, 0);
});
test('outside subscriptions the host can select a private patch review', async (t) => {
  const f = fixture(t);
  f.projects.length = 0;
  f.review.projectId = 'tasks';
  assert.equal(await f.handle(event), 'imported');
  assert.equal(await f.handle(work), 'refused');
  assert.equal(f.commands.length, 1);
  assert.equal(f.commands[0].action.projectId, 'tasks');
});
test('a named workspace keeps the host binding for reviews and grants no project work', async (t) => {
  const f = fixture(t);
  f.projects.length = 0;
  Object.assign(f.review, { projectId: 'tasks', workspaceVersion: 'named-checkout-version' });
  assert.equal(await f.handle(event), 'imported');
  assert.equal(await f.handle(work), 'refused');
  assert.equal(f.commands.length, 1);
  assert.deepEqual(f.commands[0].action, f.review);
  assert.equal(f.commands[0].action.paths, undefined);
});
test('work imports an issue, imports a fresh PR with local instructions, and can use existing findings', async (t) => {
  const f = fixture(t);
  f.message.text = issue;
  assert.equal(await f.handle(work), 'imported');
  assert.deepEqual(f.commands[0].action, { kind: 'import', projectId: project.projectId, urls: [issue] });
  f.message.text = pr;
  assert.equal(await f.handle({ ...work, event_ts: '13' }), 'imported');
  assert.deepEqual(f.commands[1].action, { kind: 'import', projectId: project.projectId, urls: [pr], instructions: PULL_REQUEST_WORK });
  f.review.target = target;
  f.issues.push({ target, actions: ['follow-up', 'review'], pullRequest: { url: pr, headSha } });
  assert.equal(await f.handle({ ...work, event_ts: '14' }), 'imported');
  assert.deepEqual(f.commands[2].action, { kind: 'follow-up', target, instructions: PULL_REQUEST_WORK });
  f.issues[0].actions = ['follow-up'];
  assert.equal(await f.handle({ ...work, event_ts: '15' }), 'refused');
  f.issues[0].actions = ['follow-up', 'review'];
  f.issues[0].pullRequest.headSha = 'c'.repeat(40);
  assert.equal(await f.handle({ ...work, event_ts: '16' }), 'refused');
  assert.equal(f.commands.length, 3);
});
test('plain text is explicit scratch, third-party text uses no tools, project prefix binds exactly', async (t) => {
  const f = fixture(t);
  f.message.text = 'Write a plan';
  assert.equal(await f.handle(work), 'imported');
  assert.deepEqual(f.plans[0], { hostId: 'h', scratch: true, description: f.message.text, readOnly: false });
  assert.equal(f.commands[0].action.mode, 'standalone');
  f.message.user = 'UOTHER';
  assert.equal(await f.handle({ ...work, event_ts: '13' }), 'imported');
  assert.equal(f.commands[1].action.mode, 'inspect');
  f.message.text = 'demo: fix this test';
  assert.equal(await f.handle({ ...work, event_ts: '13.1' }), 'imported');
  assert.equal(f.commands[2].action.mode, 'inspect');
  f.message.user = who;
  assert.equal(await f.handle({ ...work, event_ts: '14' }), 'imported');
  assert.deepEqual(f.commands[3].action, { kind: 'create', projectId: project.projectId, description: 'fix this test' });
  f.projects.push(project);
  assert.equal(await f.handle({ ...work, event_ts: '15' }), 'refused');
  assert.equal(f.commands.length, 4);
  assert.doesNotMatch(f.logs.join(' '), /Write a plan|fix this test/);
});
test('one authorized reaction submits every distinct visible PR privately, only once', async (t) => {
  const f = fixture(t);
  const next = 'https://github.com/example/other/pull/42';
  const urls = [pr, next];
  f.message.text = 'Private context <' + pr + '|PR> ' + next + ' ' + issue + ' <' + pr + '|see ' + pr + '777>';
  Object.assign(f.message, {
    attachments: [{ title_link: pr + '8' }],
    blocks: [{ type: 'link', url: next, text: 'read ' + pr + '9' }],
  });
  f.review = { kind: 'review-batch', description: 'review ' + urls.join('\n'), items: urls.map((url) => ({ url, headSha, title: 'PR' })) };
  assert.equal(await f.handle(event), 'imported');
  assert.equal(await f.handle(event), 'imported');
  assert.equal(await f.handle(work), 'refused');
  assert.equal(f.writes, 0);
  assert.equal(f.commands.length, 1);
  assert.deepEqual(f.commands[0].action, f.review);
  assert.deepEqual(f.plans, [{ hostId: 'h', description: f.review.description }]);
  assert.doesNotMatch(JSON.stringify([f.plans, f.logs, f.commands]), /Private context|issues\/7|98777/);
  f.review.items.reverse();
  assert.equal(await f.handle({ ...event, event_ts: '44' }), 'refused');
  assert.equal(f.commands.length, 1);
});

test('ignore hidden links and unrelated unfurls, refuse ambiguity, support rich Slack messages', () => {
  const expected = { kind: 'review', url: pr };
  assert.deepEqual(reactionIntent({ text: '<' + pr + '|PR>', attachments: [{ title_link: pr + '1' }] }, 'review', who), expected);
  assert.deepEqual(reactionIntent({ attachments: [{ title_link: pr }] }, 'review', who), expected);
  assert.deepEqual(reactionIntent({ blocks: [{ type: 'rich_text', elements: [{ type: 'link', url: pr }] }] }, 'review', who), expected);
  assert.deepEqual(reactionIntent({ text: pr + ' ' + pr + '2' }, 'review', who), { kind: 'review-batch', urls: [pr, pr + '2'] });
  assert.throws(() => reactionIntent({ text: pr + ' ' + pr + '2' }, 'work', who));
  assert.throws(() => reactionIntent({ text: Array.from({ length: 21 }, (_, n) => pr + n).join(' ') }, 'review', who));
  assert.throws(() => reactionIntent({ text: issue }, 'review', who));
  for (const text of [pr + 'oops', 'https://other.invalid/?url=' + pr, pr + '.3', pr + '-bogus'])
    for (const mode of ['review', 'work'] as const)
      assert.throws(() => reactionIntent({ text }, mode, who));
  assert.deepEqual(reactionIntent({ text: 'Take a look\n' + pr + '/files#diff-abc' }, 'review', who), expected);
});
test('preview submits no commands', async (t) => {
  const f = fixture(t, true);
  assert.equal(await f.handle(event), 'preview');
  assert.equal(f.plans.length, 1);
  assert.equal(f.commands.length, 0);
});
