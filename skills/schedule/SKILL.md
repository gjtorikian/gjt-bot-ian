---
name: schedule
description: Save a request so that the bot runs it again on a schedule, list the saved schedules, or remove one. Use when the user asks for something to happen on repeat ("every weekday at 9, find … and …", "each Monday", "daily", "every hour"), asks what is scheduled, or asks to stop, remove, or change a schedule.
---

# Scheduled statements

A scheduled statement is a request that the user saves one time. The bot then
runs it at each due time, as a new pi run, and sends the reply to the user as
a direct message.

You save, list, and remove statements with one script:
`../../schedule-cli.ts`, relative to the directory of this skill. Start each
command block below with these two lines, with the absolute path of the script:

```sh
cli="/absolute/path/to/schedule-cli.ts"
node="${BOT_NODE:-node}"
```

`$BOT_NODE` is the Node that runs the bot. Use it as shown: a different `node`
can be too old to run the script.

## Save a statement

Split the request into two parts: when it runs, and what it does.

### When

Write the time as a cron rule with five fields: minute, hour, day of month,
month, day of week.

- Use numbers only. The day of week is 0 to 6, and 0 is Sunday. `*`, `a-b`,
  `a,b`, and `*/n` work. Names such as `MON` do not.
- The time is the local time of the laptop.
- "Every weekday at 9" is `0 9 * * 1-5`. "Each Monday at 14:30" is
  `30 14 * * 1`. "Every hour" is `0 * * * *`.
- A daily or weekly request must give a time of day. If the user gave none
  ("every weekday"), ask for one and save nothing. Do not pick a time.
- A request for one run at one time ("tomorrow at 3") is not a schedule. Say
  that the bot cannot do that.

### What

The statement is the request without its time words. A later pi run gets only
the statement. That run has none of this conversation.

- Keep each name and condition that the user gave: repositories, labels,
  authors, skill names, limits.
- Replace each reference that only this conversation can resolve ("that
  repo", "them", "the usual label") with what it points to.
- Do not add a step. Do not remove one.
- Put no time words in the statement. A statement that says "every weekday"
  asks the later run to make a schedule.

### Save

```sh
"$node" "$cli" add --name "Approve automated docs PRs" --cron "0 9 * * 1-5" <<'STATEMENT'
Find the open pull requests in owner/repo that have the label automated-docs.
Run the approve-merge-label skill on each one.
STATEMENT
```

Give the statement on standard input, as shown, so that its quotes need no
escape. The name is one short line that the user knows the schedule by.

The script prints the saved schedule as JSON, with its `id` and its `next` due
time. If it prints an error, it saved nothing: correct the cause and try again.

Do not do the work of the statement now, unless the user also asks for a run
now.

## List and remove

```sh
"$node" "$cli" list
"$node" "$cli" remove "$id"
```

- `list` prints each schedule with its `id`, `name`, `cron`, `prompt`, and
  `next` due time.
- To remove a schedule, find its `id` with `list`. If the words of the user
  fit more than one schedule, ask which one.
- To change a schedule, remove it and add the new one. Tell the user about
  both.
- Do not edit the file of schedules by hand.

## In a scheduled run

A request that ends with a "Scheduled statement" note is a run that a schedule
started. Do the work that it names. Do not add or remove a schedule in that
run: the script refuses.

## Report

After a save, tell the user:

- the name and the id,
- when it runs, in words, and the `next` due time,
- the statement, word for word,
- that the result comes as a direct message, and that a reply in its thread
  continues that run.

After a removal, give the name of the schedule that is gone. Do not say that a
statement ran: a save only schedules it.
