import { App } from '@slack/bolt';
import { ask } from './brain.ts';
import { registerSlackHandlers } from './slack.ts';
import { localApiClient, localApiConfig, startLocalApi } from './local-api.ts';
import { boardWatchConfig, createBoardWatch } from './board-watch.ts';
import { boardReactionsConfig, createBoardReactions } from './board-reactions.ts';
import { createSchedules, schedulesConfig } from './schedules.ts';
import { emojiName } from './emoji.ts';
import { claimListener } from './listener.ts';

// Fail closed: with no allowlist configured, the bot answers nobody.
// Everyone on this list gets full tool access to this laptop through pi.
const ALLOWED = new Set(
  (process.env.SLACK_ALLOWED_USERS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
);
if (ALLOWED.size === 0) {
  console.error('SLACK_ALLOWED_USERS is empty — set it to your Slack member ID (U…) and restart.');
  process.exit(1);
}
const localConfig = localApiConfig(process.env, ALLOWED);
const boardConfig = boardWatchConfig(process.env, ALLOWED);
const reactionsConfig = boardReactionsConfig(process.env);
const scheduleConfig = schedulesConfig(process.env, ALLOWED);
const warningEmoji = emojiName(process.env, 'BOT_WARNING_EMOJI');
const deniedEmoji = emojiName(process.env, 'BOT_DENIED_EMOJI');
if (!process.env.SLACK_APP_TOKEN) throw Error('Set SLACK_APP_TOKEN.');
claimListener(process.env.SLACK_APP_TOKEN);

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
  clientOptions: {
    timeout: 15_000,
    retryConfig: { retries: 1 },
    rejectRateLimitedCalls: true,
  },
});

// Scheduled statements run through the same pi as a Slack request. With no
// statement saved, nothing runs.
const schedules = createSchedules({
  warningEmoji,
  config: scheduleConfig, client: localApiClient(process.env.SLACK_BOT_TOKEN), ask,
});

registerSlackHandlers(app, {
  allowedUsers: ALLOWED,
  deniedEmoji, warningEmoji,
  // A reply under the result of a scheduled run continues that run's session.
  ask: (prompt, key, onProgress) => ask(prompt, schedules.sessionKey(key), onProgress),
});

// The Workgraph adapter is silent in Slack. Use npm run reactions for just
// this handler, without chat, watchers or schedules.
if (reactionsConfig) {
  const reactions = createBoardReactions({
    config: reactionsConfig, allowedUsers: ALLOWED, client: localApiClient(process.env.SLACK_BOT_TOKEN),
  });
  app.event('reaction_added', async ({ event }) => { await reactions.handle(event); });
}

await app.start();
try {
  const localApi = await startLocalApi(localConfig
    ? { config: localConfig, client: localApiClient(process.env.SLACK_BOT_TOKEN) }
    : { config: null });
  if (localApi) console.log(`Local notifications: http://127.0.0.1:${localApi.address().port}/notify`);
} catch (err) {
  await app.stop();
  throw err;
}
// The board is asked, never told: it knows nothing about this bot.
if (boardConfig) {
  createBoardWatch({ config: boardConfig, client: localApiClient(process.env.SLACK_BOT_TOKEN) }).start();
}
schedules.start();
console.log(`gjt-bot-ian connected — allowlist: ${[...ALLOWED].join(', ')}`);
