import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { claimListener } from '../listener.ts';

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'bot-lock-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const token = 'test-app-not-a-real-token';
  const env = {
    HOME: home, SLACK_APP_TOKEN: token, SLACK_BOT_TOKEN: 'test', SLACK_ALLOWED_USERS: 'UDEMO',
    WORKG_PROFILE: join(home, 'profile.json'), BOT_MODEL: 'test/model', BOT_THINKING: 'low',
  };
  function start(file: string, extra: NodeJS.ProcessEnv = {}, args: string[] = []) {
    return spawnSync(process.execPath, [fileURLToPath(new URL('../' + file, import.meta.url)), ...args],
      { env: { ...env, ...extra }, encoding: 'utf8', timeout: 5000 });
  }
  return { home, token, start };
}

test('without any configured trigger the quiet listener stops before opening Slack', (t) => {
  const { start } = setup(t);
  const result = start('reactions.ts');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /BOT_BOARD_REVIEW_EMOJI or BOT_BOARD_WORK_EMOJI/);
});

test('the full bot, quiet listener and preview cannot split events on one app token', (t) => {
  const { home, token, start } = setup(t);
  const release = claimListener(token, home);
  try {
    for (const [file, args] of [['app.ts', []], ['reactions.ts', []], ['reactions.ts', ['--preview']]] as [string, string[]][]) {
      const result = start(file, { BOT_BOARD_WORK_EMOJI: 'build_it' }, args);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /already has a local listener/);
      assert.ok(!result.stderr.includes(token));
    }
    const other = claimListener('second-app', home);
    other();
    assert.ok(!readdirSync(join(home, '.gjt-bot-ian', 'listeners')).join('').includes(token));
  } finally {
    release();
  }
  const next = claimListener(token, home);
  next();
});
