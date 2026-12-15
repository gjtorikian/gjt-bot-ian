// Run this instead of app.ts to keep chat, reminders and schedules offline.
// Intentionally no brain, scheduler, watcher, local notification server or DM.
import { App, SocketModeReceiver, LogLevel } from '@slack/bolt';
import { boardReactionsConfig, createBoardReactions } from './board-reactions.ts';
import { workgraph, type ReactionStatus } from './workgraph-v1.ts';
import { claimListener } from './listener.ts';

const config = boardReactionsConfig(process.env);
const allowedUsers = new Set((process.env.SLACK_ALLOWED_USERS || '').split(',').map((s) => s.trim()).filter(Boolean));
const preview = process.argv[2] === '--preview';
if (process.argv.length > (preview ? 3 : 2)) throw Error('Usage: npm run reactions [-- --preview]');
if (!config?.profile) throw Error('Set WORKG_PROFILE and at least one of BOT_BOARD_REVIEW_EMOJI or BOT_BOARD_WORK_EMOJI.');
if (allowedUsers.size !== 1 || !/^[UW][A-Z0-9]+$/.test([...allowedUsers][0]!))
  throw Error('Set SLACK_ALLOWED_USERS to your own Slack member ID for reactions-only mode.');
const token = process.env.SLACK_BOT_TOKEN;
const appToken = process.env.SLACK_APP_TOKEN;
if (!token || !appToken) throw Error('Set Slack bot and app tokens.');
claimListener(appToken);
const receiver = new SocketModeReceiver({ appToken, logLevel: LogLevel.ERROR });
const app = new App({
  token, receiver, logLevel: LogLevel.ERROR,
  clientOptions: { timeout: 15_000, retryConfig: { retries: 1 }, rejectRateLimitedCalls: true },
});
const log = (line: string) => console.log(new Date().toISOString(), line);
const reactions = createBoardReactions({
  config, allowedUsers, preview, log,
  client: { reactions: { get: (args) => app.client.reactions.get(args) } },
});
let connected = false;
let reachable: boolean | undefined;
const status: ReactionStatus = { mode: preview ? 'preview' : 'live', review: config.review, work: config.work };
const profile = config.profile;
async function health() {
  if (!connected) return;
  try {
    const operator = await workgraph(profile, fetch);
    await operator.heartbeat(status);
    if (!reachable) log('Workgraph connected.');
    reachable = true;
  } catch {
    if (reachable !== false) log('Workgraph unreachable. Check workg doctor and retry the reaction once connected.');
    reachable = false;
  }
}
receiver.client.on('connected', () => {
  connected = true;
  log('Slack connected · ' + (preview ? 'preview' : 'live') + ' · private reviews ' +
    (config.review || 'off') + ' · work ' + (config.work || 'off') + ' · Slack writes off');
  void health();
});
for (const name of ['reconnecting', 'disconnected']) receiver.client.on(name, () => {
  connected = false;
  log('Slack ' + name);
});
app.event('reaction_added', async ({ event }) => {
  const outcome = await reactions.handle(event);
  if (outcome === 'ignored') return;
  status.last = {
    at: new Date().toISOString(),
    action: event.reaction === status.review ? 'review' : 'work',
    outcome: outcome === 'imported' ? 'accepted' : outcome,
  };
  await health();
});
app.error(async () => log('Event failed. Inspect Workgraph before retrying.'));
try {
  await app.start();
  setInterval(health, 60_000).unref();
} catch {
  log('Cannot start Slack Socket Mode. Check app token, scopes and network.');
  process.exit(1);
}
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, async () => {
  await app.stop();
  process.exit(0);
});
