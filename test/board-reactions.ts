import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Mock, TestContext } from 'node:test';
import {
  boardReactionsConfig, createBoardReactions, githubLinks, projectFor, PULL_REQUEST_WORK,
} from '../board-reactions.ts';
import type { ReactionEvent } from '../board-reactions.ts';

// Slack payloads are inspected loosely here; board-reactions.ts checks them against the SDK's types.
type SlackCall = (args: any) => Promise<any>;
interface FakeClient {
  conversations: { replies: Mock<SlackCall> };
  reactions: { add: Mock<SlackCall> };
}

const ALLOWED = new Set(['UALLOWED']);
const BOARD = 'http://127.0.0.1:4517';
const PR = 'https://github.com/acme/emulate/pull/206';
const ISSUE = 'https://github.com/acme/emulate/issues/41';

function reaction(overrides: Partial<ReactionEvent> = {}): ReactionEvent {
  return { user: 'UALLOWED', reaction: 'memo', item: { type: 'message', channel: 'C0CHANNEL', ts: '1700000000.000100' }, ...overrides };
}

// A Slack whose message the test sets, and a board that records what it is sent.
function fixture(t: TestContext, message: unknown = { ts: '1700000000.000100', text: `look at <${PR}|#206>` }, ack = ':received:') {
  const client: FakeClient = {
    conversations: { replies: t.mock.fn<SlackCall>(async () => ({ ok: true, messages: message ? [message] : [] })) },
    reactions: { add: t.mock.fn<SlackCall>(async () => ({ ok: true })) },
  };
  const board = {
    projects: [{ id: 'proj-1', name: 'emulate', path: '/repos/emulate' }, { id: 'proj-2', name: 'Radar', path: '/repos/radar' }],
    down: false,
    reply: { created: [{ id: 'emulate-1', title: 'Review PR #206' }], skipped: [], existing: [], started: [], notes: [] } as unknown,
    status: 200,
    imports: [] as { id: string; body: any }[],
  };
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    if (board.down) throw new Error('connect ECONNREFUSED');
    const path = String(url).slice(BOARD.length);
    if (path === '/api/projects') return Response.json(board.projects);
    const imported = /^\/api\/projects\/([^/]+)\/import$/.exec(path);
    if (imported && init?.method === 'POST') {
      board.imports.push({ id: decodeURIComponent(imported[1]!), body: JSON.parse(String(init.body)) });
      return Response.json(board.reply, { status: board.status });
    }
    return new Response('nope', { status: 404 });
  }) as typeof fetch;
  const logs: string[] = [];
  const reactions = createBoardReactions({
    config: boardReactionsConfig({ BOT_BOARD_REVIEW_EMOJI: 'memo', BOT_BOARD_WORK_EMOJI: 'exclamation', BOT_BOARD_ACK_EMOJI: ack })!,
    allowedUsers: ALLOWED, client, fetch: fetchFn, log: (line) => logs.push(line),
  });
  const acks = () => client.reactions.add.mock.calls.map((call) => call.arguments[0]);
  return { board, client, logs, reactions, acks };
}

test('there are no default emoji: nothing named means nothing heard, and bad names fail closed', () => {
  assert.equal(boardReactionsConfig({}), null);
  assert.equal(boardReactionsConfig({ BOT_BOARD_REVIEW_EMOJI: ' ', BOT_BOARD_WORK_EMOJI: '' }), null);
  assert.deepEqual(boardReactionsConfig({ BOT_BOARD_REVIEW_EMOJI: ':eyes:', BOT_BOARD_WORK_EMOJI: 'rocket' }),
    { url: BOARD, review: 'eyes', work: 'rocket' });
  assert.deepEqual(boardReactionsConfig({ BOT_BOARD_WORK_EMOJI: 'exclamation' }),
    { url: BOARD, review: null, work: 'exclamation' });
  for (const env of [
    { BOT_BOARD_REVIEW_EMOJI: 'not an emoji' }, { BOT_BOARD_WORK_EMOJI: '📝' },
    { BOT_BOARD_REVIEW_EMOJI: 'rocket', BOT_BOARD_WORK_EMOJI: 'rocket' },
    { BOT_BOARD_WORK_EMOJI: 'rocket', PWUI_URL: 'ftp://board' },
  ]) assert.throws(() => boardReactionsConfig(env));
});

test('legacy imports are silent unless an acknowledgment is configured', async (t) => {
  const f = fixture(t, undefined, ' ');
  assert.equal(await f.reactions.handle(reaction()), 'imported');
  assert.equal(f.acks().length, 0);
  assert.equal(boardReactionsConfig({ BOT_BOARD_ACK_EMOJI: 'received' }), null);
  assert.throws(() => boardReactionsConfig({ BOT_BOARD_REVIEW_EMOJI: 'memo', BOT_BOARD_ACK_EMOJI: 'bad name' }), /BOT_BOARD_ACK_EMOJI/);
});

test('an emoji that is not named is not accepted, even when the other one is', async (t) => {
  const f = fixture(t);
  const only = createBoardReactions({
    config: { url: BOARD, review: null, work: 'exclamation' },
    allowedUsers: ALLOWED, client: f.client, fetch: fetch, log: () => {},
  });
  assert.equal(await only.handle(reaction({ reaction: 'memo' })), 'ignored');
  assert.equal(f.client.conversations.replies.mock.callCount(), 0);
});

test('links are found wherever the message keeps them, once each', () => {
  const message = {
    text: `see <${PR}|#206> and ${PR}#issuecomment-1 and <${ISSUE}>`,
    attachments: [{ title_link: 'https://github.com/acme/radar/pull/9', fallback: '[acme/radar] PR #9' }],
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '<https://github.com/acme/emulate/issues/42/|forty-two>' } }],
  };
  assert.deepEqual(githubLinks(message), [
    { url: PR, repo: 'emulate', kind: 'pull' },
    { url: ISSUE, repo: 'emulate', kind: 'issues' },
    { url: 'https://github.com/acme/radar/pull/9', repo: 'radar', kind: 'pull' },
    { url: 'https://github.com/acme/emulate/issues/42', repo: 'emulate', kind: 'issues' },
  ]);
  assert.deepEqual(githubLinks({ text: 'https://github.com/acme/emulate and https://gitlab.com/a/b/issues/1' }), []);
  assert.deepEqual(githubLinks(undefined), []);
});

test('a repo matches the project with its name, exactly or else alone in lowercase', () => {
  const projects = [{ id: 'a', name: 'emulate' }, { id: 'b', name: 'Radar' }, { id: 'c', name: 'Pipes' }, { id: 'd', name: 'pipes' }];
  assert.equal(projectFor(projects, 'emulate')?.id, 'a');
  assert.equal(projectFor(projects, 'radar')?.id, 'b');
  assert.equal(projectFor(projects, 'pipes')?.id, 'd');
  assert.equal(projectFor(projects, 'PIPES'), null);
  assert.equal(projectFor(projects, 'other'), null);
});

test('the review emoji sends a pull request as a review card and leaves an acknowledgment', async (t) => {
  const f = fixture(t);
  assert.equal(await f.reactions.handle(reaction()), 'imported');
  assert.deepEqual(f.board.imports, [{ id: 'proj-1', body: { urls: [PR] } }]);
  assert.deepEqual(f.acks(), [{ channel: 'C0CHANNEL', timestamp: '1700000000.000100', name: 'received' }]);
  assert.match(f.logs.join('\n'), /reaction\.imported emulate: 1 created, 0 already there/);
  // The message itself was asked for, not its thread.
  assert.deepEqual(f.client.conversations.replies.mock.calls[0]?.arguments[0], { channel: 'C0CHANNEL', ts: '1700000000.000100', limit: 1 });
});

test('the work emoji sends issues as work, and pull requests as work with instructions', async (t) => {
  const f = fixture(t, { ts: '1700000000.000100', text: `${ISSUE} then ${PR}` });
  assert.equal(await f.reactions.handle(reaction({ reaction: 'exclamation' })), 'imported');
  assert.deepEqual(f.board.imports, [{ id: 'proj-1', body: { urls: [ISSUE, PR], instructions: PULL_REQUEST_WORK } }]);
  assert.equal(f.acks().length, 1);

  // Issues alone carry no instructions: an issue runs on its own text.
  const g = fixture(t, { ts: '1700000000.000100', text: ISSUE });
  assert.equal(await g.reactions.handle(reaction({ reaction: 'exclamation' })), 'imported');
  assert.deepEqual(g.board.imports, [{ id: 'proj-1', body: { urls: [ISSUE] } }]);
});

test('the review emoji on an issue is refused: an issue cannot be a review card', async (t) => {
  const f = fixture(t, { ts: '1700000000.000100', text: ISSUE });
  assert.equal(await f.reactions.handle(reaction()), 'refused');
  assert.equal(f.board.imports.length, 0);
  assert.equal(f.acks().length, 0);
  assert.match(f.logs.join('\n'), /refused \(no pull request link\)/);
});

test('reactions from others, other emoji, and non-messages are ignored without a word', async (t) => {
  const f = fixture(t);
  assert.equal(await f.reactions.handle(reaction({ user: 'USTRANGER' })), 'ignored');
  assert.equal(await f.reactions.handle(reaction({ reaction: 'eyes' })), 'ignored');
  assert.equal(await f.reactions.handle(reaction({ item: { type: 'file', channel: 'C0CHANNEL', ts: '1' } })), 'ignored');
  assert.equal(f.client.conversations.replies.mock.callCount(), 0);
  assert.equal(f.board.imports.length, 0);
  assert.deepEqual(f.logs, []);
});

test('a message with no link, or one the bot cannot read, gets no acknowledgment', async (t) => {
  const f = fixture(t, { ts: '1700000000.000100', text: 'nothing to see' });
  assert.equal(await f.reactions.handle(reaction({ reaction: 'exclamation' })), 'refused');
  assert.match(f.logs.join('\n'), /no issue or pull request link/);

  const g = fixture(t, null);
  assert.equal(await g.reactions.handle(reaction()), 'refused');
  assert.match(g.logs.join('\n'), /message not readable/);

  const h = fixture(t);
  h.client.conversations.replies.mock.mockImplementation(async () => { throw new Error('missing_scope'); });
  assert.equal(await h.reactions.handle(reaction()), 'refused');
  assert.equal(h.acks().length, 0);
});

test('links go to their own repos, and a repo not on the board stops everything', async (t) => {
  const f = fixture(t, { ts: '1700000000.000100', text: `${PR} https://github.com/acme/radar/pull/9` });
  assert.equal(await f.reactions.handle(reaction()), 'imported');
  assert.deepEqual(f.board.imports.map((one) => one.id), ['proj-1', 'proj-2']);
  assert.equal(f.acks().length, 1);

  const g = fixture(t, { ts: '1700000000.000100', text: `${PR} https://github.com/acme/unknown/pull/1` });
  assert.equal(await g.reactions.handle(reaction()), 'refused');
  assert.equal(g.board.imports.length, 0);
  assert.equal(g.acks().length, 0);
  assert.match(g.logs.join('\n'), /no board project named unknown/);
});

test('a link already on the board still earns an acknowledgment; an objection or a dead board does not', async (t) => {
  const f = fixture(t);
  f.board.reply = { created: [], skipped: [PR], existing: [{ ref: 'github-pr:acme/emulate#206', id: 'emulate-1' }], started: [], notes: [] };
  assert.equal(await f.reactions.handle(reaction()), 'imported');
  assert.equal(f.acks().length, 1);
  assert.match(f.logs.join('\n'), /0 created, 1 already there/);

  const g = fixture(t);
  g.board.reply = { error: `${PR}: Not a Linear, GitHub, or Slack URL` };
  g.board.status = 400;
  assert.equal(await g.reactions.handle(reaction()), 'refused');
  assert.equal(g.acks().length, 0);
  assert.match(g.logs.join('\n'), /refused \(emulate: https:\/\/github\.com\/acme\/emulate\/pull\/206: Not a Linear/);

  const h = fixture(t);
  h.board.down = true;
  assert.equal(await h.reactions.handle(reaction()), 'refused');
  assert.equal(h.acks().length, 0);
  assert.match(h.logs.join('\n'), /board unreachable at http:\/\/127\.0\.0\.1:4517/);
});

test('an acknowledgment that is already there is not an error', async (t) => {
  const f = fixture(t);
  f.client.reactions.add.mock.mockImplementation(async () => {
    throw Object.assign(new Error('An API error occurred: already_reacted'), { data: { error: 'already_reacted' } });
  });
  assert.equal(await f.reactions.handle(reaction()), 'imported');
  assert.doesNotMatch(f.logs.join('\n'), /ack\.error/);

  f.client.reactions.add.mock.mockImplementation(async () => {
    throw Object.assign(new Error('An API error occurred: missing_scope'), { data: { error: 'missing_scope' } });
  });
  assert.equal(await f.reactions.handle(reaction()), 'imported');
  assert.match(f.logs.join('\n'), /ack\.error/);
});
