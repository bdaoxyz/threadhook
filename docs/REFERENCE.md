# threadhook reference

Start with the [README](../README.md). `bin/threadhook --help` lists every command.

## Files

Everything lives in `~/Library/Application Support/threadhook/` (or `$THREADHOOK_DIR`), never in the repo:

| File | What | Mode |
|---|---|---|
| `routes.json` | which bot owns which project or title, and whether its route is `live` ([example](routes.example.json)) | not secret |
| `bots.json` | each bot's webhook address and signing style (`auth`), plus `allowedHosts` ([example](bots.example.json)) | 600 |
| `secrets/<bot>` | the bot's signing secret, nothing else | 600, folder 700 |
| `secrets/t3-token` | threadhook's own read-only T3 login | 600 |
| `incoming/` | where a bot's two files wait for `secret set` or `bot add` | folder 700 |
| `state/state.json` | what was seen, held, asked and delivered | 600, folder 700 |
| `state/history.jsonl` | ids and outcomes for `report`, never a title or text (1 MB, plus 4 older files) | 600 |
| `state/dead-letter.jsonl` | events that kept failing, one per line (at most 30 days and 1 MB) | 600 |
| `app/` | the copy of the program that the service runs | |

A bot's secret is always `secrets/<bot>`: the path follows from the bot's name. A settings file with a mistake in it is reported by place,
never quoted. Changing `bots.json` or a secret needs `install` again; `routes.json` is picked up by itself.

## Adding a bot from two files

```sh
bin/threadhook bot add my-bot      # takes in incoming/my-bot.secret and incoming/my-bot.bots.json, then deletes them
```

It takes only that bot's address, style and secret. A `secretFile` or `allowedHosts` in the bot's file is ignored. It refuses a file that
describes any other bot, a host that isn't on this Mac's `allowedHosts`, and (without `--replace`) a bot that is already set up. When it
refuses, nothing is changed and the incoming files stay. `bots.json` must exist first; `"bots": {}` is enough.

## Signing styles (`auth`)

Every request has an `Idempotency-Key` header equal to the event id, the same on every retry.

- `standard-webhooks`: `webhook-id` (the event id), `webhook-timestamp`, `webhook-signature: v1,<base64 HMAC-SHA256>` over
  `id.timestamp.body`, keyed with the base64-decoded part of the secret after `whsec_`. The secret never travels.
- `github-hmac`: `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the body>`. The secret never travels.
- `bearer`: `Authorization: Bearer <secret>`. The secret is sent on every request.

## Events

| `event` | `eventKind` | When |
|---|---|---|
| `thread.finished` | `finished` | a run ended well and its thread is idle |
| `thread.failed` | `failed` | a run failed |
| `thread.cancelled` | `canceled` | a run was cancelled or interrupted |
| `request.opened` | `question` | a thread asks something |
| `request.resolved` | `resolved` | that question is closed |
| `threadhook.down` | `down` | threadhook is cut off from T3 (only with `alertRoute`) |
| `test` | `test` | `threadhook test` |

Common fields: `event`, `eventKind`, `eventId`, `machine`, `threadId`, `title`, `project`, `projectId`, `text` (a ready-to-read summary), `sentAt`, `route`,
`relayVersion`. A run's end adds `runId`, `status`, `startedAt`, `completedAt`, `durationSec`, `lastReply` and, for a failure, `error`. A question adds `requestId`,
`questions`, `context` and `answerable`.

- `startedBy` says who sent the message that started the run, as T3 records it:
  `{ "createdBy": "user" | "agent", "creationSource": "web" | "mobile" | "mcp" | "provider", "inputIntent": ... }`, or `null` when T3
  doesn't say. `user` from `web` or `mobile` means someone typed it in the T3 app.
- The reply, error and context come from the run the event is about, never from an earlier one.
- `request.resolved` has ids, `kind`, `status` and times only: never the answer, the title or the project's name. Match it to the question by
  `requestId`.
- Sub-task threads: a finish isn't sent, a failure or cancel is.

## Why something was skipped

| Reason | Meaning |
|---|---|
| `no-prefix` | the title doesn't start with `titlePrefix` |
| `typed-by-user` | a finished run that was started by typing in the T3 app |
| `still-working` | the run's own last reply says it is still going, on its first or last line, and nothing else that matters |
| `no-route` | no bot owns the thread |
| `opening-not-sent` | a question's closing whose question wasn't sent |
| `too-late` | a finish from more than 30 minutes before threadhook was back |

A `still-working` finish is held and sent after 2 hours (`held-timeout`) unless the thread starts a new run. It is not held back at all when the reply
also names an outcome, asks something, says it's blocked, or says anything else that isn't plainly "still going".

Taking the prefix off a title stops everything for that thread, including what was still queued (`withdrawn` in the log). So does renaming or moving
it to another bot's route, for the first bot. While T3 is away titles can't be checked, so queued events wait for it. The one thing still sent
is the closing of a question the bot already got.

## Delivery

**At least once.** threadhook saves an event before the first try and stops once it gets a 2xx. If the bot got the event but its answer was lost,
threadhook can't tell and sends it again, always with the same `eventId`, up to a day later. The bot must remember the ids it has
handled, in storage that survives a restart, and drop repeats.

**Retries.** One saved queue per bot (at most 500 events). Retries after 5 s, then 1, 2, 4, 8, then every 10 minutes; a restart keeps those waits. Network
errors and 5xx are retried for 24 hours, other refusals 10 times; a 429 pauses that bot until `Retry-After` (or 15 minutes). A finish not
delivered within an hour, or that got no answer 3 times, goes to the dead-letter file instead of arriving late. Failures, cancels and questions keep
trying for the day. A question's closing waits for its opening.

**Catching up.** After every restart and reconnect, threadhook compares each thread with what it last handled: finishes from the last 30 minutes;
failures, cancels and questions back to when it was last connected (at most a day). On the very first start it reports nothing older.

**Switching a route off.** With `"live": false`, or with the route removed, nothing more is sent, and what was still waiting is set aside in the dead-letter file. When a
route goes live, nothing from before that moment is sent.

## Optional settings in `routes.json`

- `"finishText": "none"` sends the end of a run without its last reply (a failure keeps its error line). The default, `"full"`, includes up to 600 characters.
- `"alertRoute": "<route>"` names the live route that is told when threadhook can't reach T3 for 10 minutes, T3 refuses its login, or it keeps
  stopping. That bot gets one `threadhook.down` event per outage. It can't report a Mac that is off or offline.

## Looking after it

```sh
bin/threadhook status              # exit 0 = all well
bin/threadhook report --since 24h  # per bot: sent, skipped and why, failed or retrying, last event
bin/threadhook dead-letters        # the events that were given up on (--clear once they are dealt with)
```

`status` exits 1 when the service isn't running or keeps stopping, T3 can't be reached or refuses the login, a setting is wrong, or there are dead letters. An
"acknowledged" event got a 2xx, which doesn't prove the bot acted on it.

The service comes back after any stop (30 seconds apart; after 3 quick stops in a row, 1 to 15 minutes apart). It replaces its T3 login 14 days before it runs out.

To try the filters without sending anything, run it by hand with a short-lived login:

```sh
TH=~/Library/Application\ Support/threadhook
(umask 077; t3 auth session issue --scope orchestration:read --ttl 1h --label threadhook-dry-run --token-only > "$TH/secrets/dry-run-token")
bin/threadhook run --dry --title-prefix "[GB]" --token-file "$TH/secrets/dry-run-token"
```

It prints each kept event in full, and each skipped one as an id and a reason. Stop it with Ctrl-C, then delete the login: `rm "$TH/secrets/dry-run-token"`.
