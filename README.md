# gjt-bot-ian

A Slack bot connected to pi on your laptop. [React directly to a channel
message](#board-reactions) to start work or review a PR. Both `npm start`
and `npm run reactions` handle reactions. Only chat requests in a channel
require an @mention. The full bot also accepts chat by DM.

## Workflows

Each Slack request runs pi in one-shot print mode. The bot loads
`pi-workflows.ts` to force new `workflow` calls into the foreground, including
calls that explicitly request `background: true`. Parallel agents inside a
workflow can still run concurrently; the tool waits for their result before pi
replies and exits. Background resume calls are blocked because the workflow
extension cannot resume in the foreground. Existing paused runs are not retried
automatically, which could repeat actions they already performed.

At `BOT_LOG_LEVEL=info`, `workflow.progress` logs show the phase, agent states,
and tool activity; `workflow.complete` or `workflow.error` records the outcome.
Slack progress shows the completed/running agent counts. A background launch,
unfinished workflow, or failed agent produces an error even if pi exits with
code 0. Restart `npm start` after changing the bot's code.

A request has no time limit. The bot stops pi only when it has reported no
event for `BOT_IDLE_TIMEOUT_MS` (default: 10 minutes). Model output and anything
a tool prints count as events, so a long request keeps running while it makes
progress. A command that prints nothing for that long is stopped as if pi had
hung; replying in the same thread continues from the saved session.

## Connect to workgraphd

Run the bot on the work host. Set `WORKG_PROFILE` in the bot's private `.env`
to the absolute path of the same `profile.json` that `workg` uses. The default
location is `~/.config/workgraphd/profile.json`. Expand the home directory
when writing the path. Keep the profile and token private.

On a host with Slack activity reporting, `workg status` shows the last
successful Inbox read by this adapter since the daemon started. The
timestamp covers manual checks too. It cannot verify Slack delivery.

Before starting the bot, check the connection without opening Slack or
running scheduled statements.

```sh
node --env-file=.env --input-type=module <<'JS'
import { workgraph } from './workgraph-v1.ts'
const host = await workgraph(process.env.WORKG_PROFILE, fetch)
console.log(host.projects.length, 'projects,', host.attention().length, 'need attention')
JS
```

Leave existing thread sessions, seen keys, schedules and run history in
place. Stop the previous instance before running `npm start`. The watcher
translates previously announced cards to their current attention IDs.
Repeated Slack deliveries for the same reaction reuse a command ID.
Imports require an active daemon. If the profile is unavailable, the bot
keeps its existing seen state and refuses intake until the host recovers.

## Board watch

The full bot checks once a minute for new items that need you. With
`WORKG_PROFILE` it reads `/api/v1/work` and sends a short DM.

```text
The board needs you: Review example/demo#91 (demo-9xc)
```

Each task shows its short title followed by the ID in parentheses. The DM lists up to five
items and counts any others. Open **Rex → Workgraph → Inbox** for questions,
findings and next steps. The legacy dashboard uses `/api/attention` and
includes the card address for replies.

- The first poll seeds `~/.gjt-bot-ian/board-seen.json` without sending
  alerts. Later restarts use this file to identify new requests.
- If the host is unreachable, the bot logs it once and keeps trying.
- `PWUI_URL` sets the legacy address only when `WORKG_PROFILE` is unset.
  `BOT_BOARD_POLL_MS` sets how often to ask and `0` turns the watch off. With more
  than one person in `SLACK_ALLOWED_USERS`, set `BOT_BOARD_USER` to the one who
  hears from the board.

## Board reactions

In a channel the app has joined, add your review reaction to the existing
post or thread reply with one open GitHub PR link. A teammate or the GitHub
app can be the author. The bot checks who added the reaction and reads the
exact message you reacted to. No repost, DM or @mention is needed.

Run **one listener**. If `npm start` is already running with the Workgraph
profile and triggers configured, you're ready. It also runs chat, board
notifications and scheduled jobs. Choose `npm run reactions` for reactions
alone, with all Slack writes disabled.

Set `WORKG_PROFILE`, `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, your own member ID
in `SLACK_ALLOWED_USERS` and at least one trigger in your private `.env` (mode 600).
Use a Slack emoji name with or without surrounding colons. Leave a value
blank or unset to disable it. There are no defaults. If you enable both
triggers, pick different names. Restart the listener after changes.

Both entrypoints check for another local listener using the same Slack app
token before connecting. Stop the current process before switching between
preview, live reactions and the full bot. The lock releases on exit. The
listener never writes a Slack token to the lock file.

| Variable | Trigger |
| --- | --- |
| `BOT_BOARD_REVIEW_EMOJI` | Review one or several PRs privately |
| `BOT_BOARD_WORK_EMOJI` | Start work |

The app uses Socket Mode and the `reaction_added` event. Give it
`reactions:read` and history access to the conversations you want. Install
changes to the manifest in your workspace and invite the app to the channel.

To preview first, run `npm run reactions -- --preview` on its own. React in
the channel and check the proposed command in the terminal. Stop the preview
with Ctrl-C, start your chosen live listener and add a fresh reaction.

Check **Rex → Workgraph → Inbox** or `workg inbox`. Both listeners log the
receipt or refusal reason in their terminal. The reaction handler posts no
reply or acknowledgment. With `npm run reactions`, `workg status` also shows
the active triggers and last outcome. Removing the emoji leaves accepted
work running. Use Workgraph to stop it.

| Reaction | Result |
| --- | --- |
| Review on one or more PRs | Start one private review per distinct PR, pinned to the current GitHub head. A subscribed project or a unique named checkout supplies read-only file tools. Otherwise the reviewer sees only the patch. |
| Work on an issue | Import it into the subscribed owner/repository. Existing issues are deduplicated. |
| Work on a PR | Start local edits with checks and independent review. Carry over completed review findings. Refuse if busy or the reviewed commit changed. |
| Work on your own `demo: do this` | Start work for that exact subscribed name or `owner/repo`. Prefixes from other authors stay tool-free. |
| Work on plain text | Request a private scratch task. Your own message can use tools with your host permissions. Someone else's plain message gets a tool-free response. |

A review reaction starts every PR in the message, up to 20 distinct PRs.
Each can incur model charges. Stacked PRs wait for their parent review.
Use one target for a work reaction. The bot ignores unrelated links in unfurl bodies.
Use only requests and repos you trust. A live reaction may spend money on
model usage. Nothing here authorizes a push, GitHub comment, approval or
merge. A duplicate delivery of the same event looks up the original receipt.
If intake is unconfirmed inspect the listener log and `workg command UUID`.

The full bot also accepts optional emoji names in `.env`. Leave these unset
for silent denials and acknowledgments and plain-text error messages.

| Variable | Applies to |
| --- | --- |
| `BOT_BOARD_ACK_EMOJI` | Acknowledge a successful legacy link import, only when `WORKG_PROFILE` is unset |
| `BOT_DENIED_EMOJI` | React to a chat request from a user outside the allowlist |
| `BOT_WARNING_EMOJI` | Prefix an error in a chat reply or scheduled DM |

Reaction-only mode never writes to Slack, even with these variables set.

## Scheduled statements

A scheduled statement is a request that you save one time. The bot runs it
again at each due time. Ask for it in words, in a DM or an @mention:

> Every weekday at 9am, find the open PRs in acme/docs that have the label
> automated-docs and the author app/docs-sync. Run the approve-merge-label
> skill on each one.

The schedule skill saves the time as a cron rule and the rest as the statement.
Each run is a new pi run that gets only the statement, so the statement must
name all that it needs. The bot sends the result to you as a DM. A reply in
that thread continues the pi session of that run.

- Ask "what is scheduled?" to list the statements. Ask "remove the docs
  schedule" to remove one. To change a statement, the bot removes it and saves
  a new one.
- Times are the local time of the laptop. A daily or weekly request needs a
  time of day. The bot asks for one; it does not pick one.
- The bot looks for due statements every 30 seconds. If a statement comes due
  while the laptop sleeps or the bot is stopped, the bot runs it one time when
  it is next awake. The bot skips a run that is more than 12 hours late.
- A statement runs with nobody there. It does what it names each time, with
  your accounts, and asks no permission. Name a narrow target: the repository,
  the label, and the permitted authors.
- A scheduled run cannot add or remove schedules.
- The statements are in `~/.gjt-bot-ian/schedules.json`. The bot reads that
  file at each look, so a new statement needs no restart. With no statement
  saved, nothing runs. `~/.gjt-bot-ian/schedule-runs.json` records what ran.
- With more than one person in `SLACK_ALLOWED_USERS`, set `BOT_SCHEDULE_USER`
  to the one who gets the results. The bot does not start without it.

## Local notifications

A trusted process on the laptop can send `POST http://127.0.0.1:3210/notify` to
deliver a DM. The JSON body accepts exactly one field:

```json
{"text":"The build finished."}
```

These are plain-text notifications. They never invoke pi. You can reply to the
notification in Slack to ask pi to act on it.

### Enable

The HTTP listener is disabled until configured. From this repo, generate a
separate random token and append the configuration to your existing `.env`:

```sh
node --input-type=module <<'NODE'
import { appendFileSync, chmodSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { parseEnv } from 'node:util';

const env = parseEnv(readFileSync('.env', 'utf8'));
if (env.BOT_LOCAL_API_PORT || env.BOT_LOCAL_API_TOKEN) {
  throw new Error('Local API already configured; edit its existing settings instead.');
}
chmodSync('.env', 0o600);
appendFileSync('.env', `\nBOT_LOCAL_API_PORT=3210\nBOT_LOCAL_API_TOKEN=${randomBytes(32).toString('hex')}\n`);
NODE
```

The token is written to the ignored `.env` file without printing it. If
`SLACK_ALLOWED_USERS` contains multiple users, also set `BOT_LOCAL_API_USER` to
the one user who should receive notifications. The bot refuses to start if that
user is not allowlisted or if the local API configuration is incomplete.

Restart the bot with `npm start`. Its startup message includes the local URL.
The Slack installation needs `im:write` and `chat:write`, already requested by
`manifest.yaml`. Slack provides the DM via
[`conversations.open`](https://docs.slack.dev/reference/methods/conversations.open/).

### Send from another process

Give the sending process only `BOT_LOCAL_API_TOKEN` and `BOT_LOCAL_API_PORT`.
It does not need either Slack token. Use the token in an `Authorization: Bearer`
header, never in the URL. For example, this command uses this repo's `.env`
without putting the token into shell history or command-line arguments:

```sh
node --env-file=.env --input-type=module <<'NODE'
const response = await fetch(`http://127.0.0.1:${process.env.BOT_LOCAL_API_PORT}/notify`, {
  method: 'POST',
  redirect: 'error',
  signal: AbortSignal.timeout(40_000),
  headers: {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${process.env.BOT_LOCAL_API_TOKEN}`,
  },
  body: JSON.stringify({ text: 'The build finished.' }),
});
console.log(response.status, await response.json());
if (!response.ok) process.exitCode = 1;
NODE
```

The bot returns `200 {"ok":true,"ts":"..."}` only after Slack confirms the post.

| Status | Meaning |
| --- | --- |
| 400 / 413 / 415 | Invalid JSON/schema, oversized body, or unsupported content type |
| 401 / 403 | Invalid token or a request that fails the local-client checks |
| 404 / 405 | Wrong path or method; only `POST /notify` exists |
| 408 | Request body took too long |
| 429 | Another notification is in progress, or 30 requests were admitted in a minute; wait 60 seconds |
| 502 | Slack delivery could not be confirmed; check your DM before retrying |

There is no persistent queue or automatic delivery retry. If the bot is stopped,
the connection fails. A lost HTTP response or Slack timeout can happen after a
message was posted, so blindly retrying may send duplicates.

### Security boundaries

- The listener binds only to IPv4 `127.0.0.1`. Use that exact address; it rejects
  other Host headers and browser-originated requests, and never trusts forwarded
  headers from proxies.
- Every request needs the separate 256-bit random token. Tokens are compared
  with `timingSafeEqual`. No CORS access is granted.
- The recipient is fixed in server configuration. Requests cannot choose users,
  channels, Slack blocks, commands, or pi prompts.
- Messages use Slack `plain_text` blocks, escaped fallback text, and disabled
  link previews. Mention-like text is treated as text.
- Bodies are limited to 16 KiB and text to 3,000 UTF-16 code units. Headers and
  bodies have five-second receive deadlines. Connections, concurrent deliveries,
  and authenticated request rates are bounded.
- Endpoint logs contain only success/failure event names, never tokens, message
  contents, or raw Slack errors.

Keep the token private and do not expose this endpoint through a tunnel or
reverse proxy. A process that can read your account's files can read `.env`;
this feature does not isolate malicious software running as your own OS user.
To rotate the token, replace it with another `randomBytes(32).toString('hex')`
value in `.env`, update trusted senders, and restart. Remove all `BOT_LOCAL_API_*`
settings and restart to disable the endpoint.

## Tests

`npm test` runs the suite without sending Slack messages. The optional live pi
test runs only when `BOT_LIVE_TEST=1` is set.

The code is TypeScript that Node 22.18 or later runs directly, with no build
step. `npm run typecheck` checks the types.
