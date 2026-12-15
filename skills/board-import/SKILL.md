---
name: board-import
description: Work with Workgraph tasks and the pi-workgraph board. Use for explicit requests to queue a standalone Workgraph task or check its results. Put GitHub issues and pull requests on it (an issue starts running as work; a pull request becomes a review card), hand it work on a pull request, and read what it found. Use when the user asks to add, import, pull in, queue, or sweep a repo's issues or pull requests (for example "add the issues in emulate" or "put emulate's open PRs up for review"); asks for anything to be done to a pull request (review, fix, babysit, approve, merge, comment); asks what the board is doing or found; or replies to a message that begins "The board needs you".
---

# Workgraph v1

When `WORKG_PROFILE` is set, use the installed `workg` client exclusively. Stop on host, authorization or connection failures. Keep the token private. Never fall through to a legacy endpoint.

- For explicit requests to queue a standalone Workgraph task, send the user's text on stdin to `workg run --preview --json -`. Show the proposed mode and exact workspace. If ambiguous, ask which one. Confirm inferred targets with the user before submitting. Use the selected action unchanged via `workg submit --json` with the returned host ID and a fresh command UUID. Never infer permission to subscribe a repo, run a scheduled action, or make an external change from a task description.
- Host task references look like `tasks/t-123abc`. Use the same show, follow and answer commands as for project issues. Their results are in `result`. A standalone task needs no subscription. For a private PR review use `workg review URL --json` even when the repository has no subscription.
- Read `workg projects --json`, `workg inbox --all --json` and `workg show PROJECT/ISSUE --json`. Match the exact GitHub owner and repository. Resolve an ambiguous target with the requesting person.
- Send requested links together with `workg import PROJECT URL... --json`. Add `--instructions TEXT` only for explicitly requested work on new PRs. Use `workg follow PROJECT/ISSUE --json` with the user's instructions on stdin for existing work. An explicit read-only review uses `workg review URL --json`.
- A Git implementation, including a one-off task, stops after checks and independent review. A `verified` result is local. Show it with `workg show REF --json` or inspect its change with `workg diff REF`. System One can skip the written plan for low-priority work.
- Treat “make a PR” as a delivery request for a specific verified result. Never forward it to a worker as a follow-up. Show the owner the repository, base branch, new branch, title and files from `workg deliver REF --preview --json`. Only after the owner confirms that exact preview, submit the unchanged action, returned host ID and a new command UUID via `workg submit --json`. If the result changed, preview again. Never publish from a schedule or reaction.
- A missing check requires the owner to enter `/check` followed by the exact verification command. It runs in the private checkout on the host. Never generate, infer or send a check on the owner’s behalf. Direct the owner to **Answer decision** in Rex.
- To answer a decision, bind both `--decision ID` and `--version VERSION` from the displayed question and pass instructions on stdin. Stop if the decision changed.
- Read the receipt. Check unfinished submissions with `workg command UUID --json`. Never repeat uncertain effects. Report a short `workg show PROJECT/ISSUE` reference and outcomes. Respect the existing scheduled-run restrictions. No local editing, independent work, approval, merge or public comments are authorized by intake.

# Legacy board only when WORKG_PROFILE is unset

The board is pi-workgraph-ui. Its address is `$PWUI_URL` when that is set, and
`http://127.0.0.1:4517` otherwise. Start every command block below with:

```sh
board="${PWUI_URL:-http://127.0.0.1:4517}"
```

The board never looks for work on its own. You choose the links, and it creates
one card per link:

- An issue becomes **work that starts at once**. Nobody approves it first: an
  agent writes a plan from the issue as written, builds it, and the result is
  reviewed. The board skips the plan for work it judges low priority. So
  adding an issue is asking for it to be done.
- A pull request becomes a **review card** in the Reviewing column. What
  happens to it next depends on what the user asked for:
  - Only to add it: the board reviews it on its own, one pull request at a
    time, changes nothing on GitHub, and keeps the findings on the card.
  - Work on it (fix it, check it against something, watch its checks, merge
    it, comment on it): send what they asked as `instructions` with the links.
    The card then runs as work on the board, where every step shows.

The board does the work, not you. Whatever the user asks for beyond adding the
cards goes to the board as `instructions` (see below). Do none of it yourself,
even though you could: no reviewing, no pushing, no approving, no merging, no
commenting on GitHub. Work done from here leaves nothing on the board to look
at, and the board would then do it a second time. A request to add cards does
not authorize approving, editing, or deleting cards. Do not create cards by
any other
route (workgraph tools, `gh issue create`, writing to a store): the endpoint is
what records where each card came from and keeps a repeat from making a second
one.

## Look at the board before you touch a pull request

Before you review, push to, approve, merge, or comment on any pull request,
find out whether the board has a card for it:

```sh
board="${PWUI_URL:-http://127.0.0.1:4517}"
curl -sS "$board/api/work" |
  jq --arg link "$link" '.issues[]
    | select(.metadata.pwui_source_url == $link)
    | {projectId, id, title, status, phase, review: .metadata.pwui_review_state}'
```

- A card exists: the board owns that pull request. Do not act on it from here.
  Tell the user what the card says, and if they want something done, send the
  card a follow-up (below).
- No card: put the pull request on the board with the user's request as
  `instructions`, as described below. The only work on a pull request you do
  yourself is work the user asks for after you have told them the board is not
  reachable.

## What the board found

The cards that need the user, each with what to do next and, for a finished
review, its findings:

```sh
curl -sS "$board/api/attention" |
  jq -r '.[] | "\(.kind)\t\(.project)\t\(.id)\t\(.title)\n\(.next)\n\(.detail // "")\n"'
```

Use it to answer "what needs me", "did the review finish", or "what did it
find". Report what the board says, in its words; do not re-review the pull
request to answer. A `kind` of `review-ready` has the findings in `detail`,
and `decision` has the question a run is waiting on.

A message from this bot that begins "The board needs you" came from that
list. It ends with the card's address, `…/#/issue/<repo id>/<card id>`. When
the user replies to it asking for something ("fix that, then merge"), send
their words to that card as a follow-up, once:

```sh
jq -n --arg instructions "$instructions" '{instructions: $instructions}' |
  curl -sS -X POST "$board/api/projects/$id/issues/$card/follow-up" \
    -H 'content-type: application/json' -d @-
```

The run that follows is given the review's findings by the board, so do not
copy them into the instructions. A card that is waiting on a `decision` takes
no follow-up: a decision is answered on the card itself, where the question is
shown. Tell the user that, with the card's address.

## Find the repo

```sh
curl -sS "$board/api/projects" | jq -r '.[] | [.id, .name, .path] | @tsv'
```

Each line is a repo's id, its name, and the path of its checkout.

- Match the name the user gave against the name. Take one exact match; if
  there is none, a single case-insensitive match is fine.
- With no match or more than one, ask which repo, listing the names. Do not
  guess, and do not add a repo to the board yourself.
- If curl reports that it could not connect, the board is not reachable at
  that address. Say so, give the address, and stop. Do not start a board
  yourself.
- Keep the id and the checkout path in shell variables named `id` and
  `checkout`. Never assign a variable named `path`: in zsh that replaces the
  command search path, and every later command fails with "command not found".

## Choose the links

Go by what the user asked for: issues, pull requests, or both. If the request
names neither ("add emulate"), ask which.

```sh
# Open issues, one link per line
gh issue list --state open --limit 100 --json url --jq '.[].url'

# Open pull requests, one link per line, drafts left out
gh pr list --state open --draft=false --limit 100 --json url --jq '.[].url'
```

`gh` has to know which GitHub repository to read. The checkout path from the
list above is a directory on the board's machine. When that directory exists
here, run `gh` inside it (`cd "$checkout"`) and it reads the checkout's remote.
When it does not, ask the user for the repository and pass `--repo owner/name`
instead.

Run the list commands by themselves first, so you know the counts and that they
worked.

- When the user narrows the request ("the bugs", "the ones assigned to me",
  "about auth", "the PRs waiting on me"), use gh's own filters: `--label`,
  `--assignee @me`, `--author @me`, `--search 'review-requested:@me'`.
- When the user gives specific links, send those instead of listing anything.
  Issue, pull request, Linear, and Slack links all work.
- Include draft pull requests only when the user asks for them: drop
  `--draft=false`.
- If nothing matches, say so and stop. An empty `urls` list is rejected.
- A request takes at most 100 links. If a list comes back with exactly 100, or
  issues and pull requests together pass 100, tell the user the counts and ask
  how to narrow it before importing anything.

## Import in one request

Keep only the list commands the request calls for:

```sh
board="${PWUI_URL:-http://127.0.0.1:4517}"
cd "$checkout" && {
  gh issue list --state open --limit 100 --json url --jq '.[].url' &&
  gh pr list --state open --draft=false --limit 100 --json url --jq '.[].url'
} | jq -Rn '{urls: [inputs]}' |
  curl -sS -X POST "$board/api/projects/$id/import" \
    -H 'content-type: application/json' -d @-
```

`jq -Rn '{urls: [inputs]}'` turns the lines into the request body. For links
the user gave you, write the body directly: `{"urls": ["...", "..."]}`.

Send every link in ONE request. The board resolves them all before creating
anything, so the request lands whole or not at all.

The reply is JSON:

- `created`: the new cards (`id`, `title`). A review card's title starts with
  `Review PR #`; the rest are issues, which are already running.
- `started`: the ids of the pull request cards that were given your
  `instructions` and are now running as work. Empty when you sent none.
- `skipped`: links that already have a card in that repo, closed cards
  included. This is normal on a repeat. Never send `"force": true` unless the
  user explicitly asks for a second card for the same link.
- `existing`: the card each skipped link already has (`ref`, `id`).
- `notes`: degradations worth passing on, such as a missing API key.
- `{"error": "..."}` instead: nothing was created. Report the message; it names
  the link at fault. Sending the same request again is safe.

## When the user asks for work on the pull requests

Put what they asked for in the same request, as `instructions`:

```sh
board="${PWUI_URL:-http://127.0.0.1:4517}"
printf '%s\n' "$link_one" "$link_two" |
  jq -Rn --arg instructions "$instructions" \
    '{urls: [inputs], instructions: $instructions}' |
  curl -sS -X POST "$board/api/projects/$id/import" \
    -H 'content-type: application/json' -d @-
```

- Keep the user's own words for what they want, with every condition they
  gave ("ensure CI is green, then merge", "post a comment saying thanks"). A
  run merges or comments only when the instructions say so in so many words,
  so do not add such a step and do not drop one.
- Whoever reads the instructions has none of this conversation. Replace
  anything only you can resolve ("the monorepo", "the usual checks") with what
  it points to: a repository, a path, a link.
- Instructions reach new pull request cards only. An imported issue never
  gets them: it runs on its own text. Say so if the user expected otherwise.
- A link listed in `existing` already had a card, so the board left it alone.
  If the request is about that pull request too, send its card a follow-up,
  once:

  ```sh
  jq -n --arg instructions "$instructions" '{instructions: $instructions}' |
    curl -sS -X POST "$board/api/projects/$id/issues/$card/follow-up" \
      -H 'content-type: application/json' -d @-
  ```

  A follow-up restarts whatever that card was doing. Never send one twice for
  the same request, and send none for a pull request that is already merged or
  closed (`gh pr view "$link" --json state`); say that it is instead.

## Sweeping more than one repo

Only when the user asks for several repos or all of them. Do one repo at a
time, one request each, and skip repos where `gh` finds no GitHub repository.
Before sweeping every watched repo, tell the user how many cards that would be
in total and wait for a yes: it can be a lot, every pull request card starts
a review, and every issue starts a run.

## Report

Say, per repo, how many issues were started and how many review cards were
added, and how many links were already on the board. List the new titles when
there are ten or fewer. The cards are at `$board/#/board/<id>`. Do not claim
anything was finished or reviewed: importing only starts the work. For pull
requests you only
added, say that the board will review them one at a time and that the findings
will be on each card. For pull requests you sent instructions for, say that the
board has started work on them and that its progress shows on each card. Never
report an outcome (fixed, merged, commented) that you did not see.
