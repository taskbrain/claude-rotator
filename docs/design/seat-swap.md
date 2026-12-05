# Seat swap: switching accounts inside the official client's own login

Status: opt-in, off by default, macOS only. The proxy mode is unchanged.
Automatic switching (`seat watch`) is off unless a lane enables it.

## What it is

In the default **proxy** mode, Claude Code talks to a local proxy
(`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` in `~/.claude/settings.json`),
and the proxy picks an account for every request.

**Seat swap** is a separate mode that leaves Claude Code completely official.
Claude Code keeps its login in two places, called the *lane* here:

| Lane | Credential (login Keychain item) | Display identity |
|---|---|---|
| Default | `Claude Code-credentials` | `oauthAccount` in `~/.claude.json` |
| `CLAUDE_CONFIG_DIR=<dir>` | `Claude Code-credentials-<8 hex digits>` (SHA-256 of the NFC-normalized path) | `oauthAccount` in `<dir>/.claude.json` |

Seat swap keeps a copy of each account's login in its own Keychain items and
moves a different account into the lane on request. Running and new `claude`
sessions that share the lane follow the lane: they keep their official
connection and their usage is billed to the account in the lane.

The credential item is a JSON object. Only its `claudeAiOauth` member is
moved, compared and stored: any other member (for example credentials of MCP
servers) stays in the lane with the value it has when the lane is written, and
never enters a vault item.

> **Never let two places hold the same login.** A refresh token rotates when
> it is used: when two copies of one login exist (the proxy and a seat swap
> account, two seat swap accounts, or a seat swap account and the directory
> it was imported from), whichever refreshes first invalidates the other.
> Log every seat swap account in separately, never import into the proxy a
> login that seat swap holds, and never start Claude Code again in a
> directory an account was imported from.

Seat swap never refreshes a token itself. The official client keeps
refreshing the credential in the lane on its own schedule; seat swap accepts
those refreshes and saves them back to the right account after the server has
confirmed whose account the new token is (see below). Network requests are
made only for that confirmation (`/api/oauth/profile`, with the token being
checked) and for usage (`/api/oauth/usage`, by `next`, `switch --auto`,
`watch`, and `switch` for the outgoing account).

## Enabling it

Seat swap reads its own configuration file, never the proxy's `config.json`.
The file is named with `--config <path>` or `CLAUDE_ROTATOR_SEAT_CONFIG`. If
`authMode` is missing or `"proxy"`, every `seat` command refuses with
`DISABLED` and touches nothing.

```json
{
  "authMode": "seat-swap",
  "seatSwap": {
    "lane": {},
    "acct": "<your macOS user name>",
    "stateDir": "<absolute path of an empty directory you own, mode 0700>",
    "initialAccount": "work",
    "accounts": {
      "work": { "source": "lane" },
      "personal": { "sourceDir": "<absolute path of a separate CLAUDE_CONFIG_DIR logged in to the other account>" }
    }
  }
}
```

- `lane`: `{}` for the default lane, or `{ "configDir": "<absolute path>" }`
  for a lane selected with `CLAUDE_CONFIG_DIR`. `~/.claude` itself may be
  named; nothing below it may.
- `acct` must equal `$USER`; `$HOME` must be the user's home directory.
- `stateDir` must be a directory of mode `0700`. It holds the ledger, journal,
  event log and lock (all `0600`). It may not be inside `~/.claude`, the
  proxy's configuration, state or data directories, or this package.
- `accounts`: at least two. The initial account normally takes the current
  lane itself (`"source": "lane"`). Every other account is imported once from
  its own configuration directory, logged in with
  `CLAUDE_CONFIG_DIR=<dir> claude` and `/login`. Account names may not start
  with `quarantine-` or `previous-`.
- Optional: `acceptRefresh` (default `true`), `marginMs` (default and minimum
  30 minutes), `watchMs` (default 120 s, minimum 60 s), `pollMs` (default and
  minimum 1 s), `selection: { "order": "reset-first" | "required-pace",
  "fiveHourWindow": true | false, "modelFamily": "fable" }`, and `auto` (see
  *Automatic switching*).

### Several lanes

One configuration can serve several lanes. Instead of `lane`,
`initialAccount` and `auto`, write `lanes`; accounts are still defined once in
`accounts`, and each lane lists the accounts it may use:

```json
{
  "authMode": "seat-swap",
  "seatSwap": {
    "acct": "<your macOS user name>",
    "stateDir": "<absolute path, mode 0700>",
    "accounts": {
      "work": { "source": "lane" },
      "research": { "source": "lane" },
      "spare": { "sourceDir": "<absolute path>" },
      "personal": { "sourceDir": "<absolute path>" }
    },
    "lanes": [
      { "id": "main", "lane": { "configDir": "<absolute path>" }, "accounts": ["work", "spare", "personal"],
        "initialAccount": "work", "auto": { "enabled": true } },
      { "id": "side", "lane": { "configDir": "<absolute path>" }, "accounts": ["research", "spare"],
        "initialAccount": "research" }
    ]
  }
}
```

- Each lane has an `id` (letters, digits, `_` and `-`, up to 32), a `lane`
  (`{}` or `{ "configDir": … }`), at least two `accounts` and an
  `initialAccount` from that list. Ids, directories and starting accounts
  must all differ, and `lane` together with `lanes` is a configuration error.
- `"source": "lane"` means the lane whose `initialAccount` the account is.
  Such an account is imported through that lane.
- **An account is never in two lanes at once.** The lanes share one
  `stateDir`, one lock and one ledger. Before a lane is written, under the
  lock, the accounts that are busy elsewhere are worked out: every other
  lane's account, the accounts another lane has marked for review, the
  starting account of a lane that was never imported (it is still in that
  lane), and the account named by another lane's unfinished operation (all
  of that lane's accounts when its journal cannot be read). `next` and
  `switch --auto` never propose them (`usage: "other-lane"`), and
  `switch --to`, `resolve` and `import` refuse them with `ACCOUNT_BUSY`.
  Because the choice is made and written under the same lock, two lanes that
  choose at the same time never take the same account.
- An account shared by two lanes is imported once, through either lane.
- A review mark set by one lane never lands on the account another lane is
  using, so a stop in one lane does not block the other lane's account.
- Lanes can be added. A lane that has been imported cannot be removed from
  `lanes` (every command would stop with `HUMAN_REVIEW`); set its
  `auto.enabled` to `false` instead.
- Every lane has its own journal (`journal.<id>.json`); a lane that stops or
  needs review blocks only itself.
- With more than one lane, `import`, `switch`, `next` and `resolve` need
  `--lane <id>` (`LANE_REQUIRED` otherwise). `status` without `--lane`
  describes every lane.
- The single-lane form is still accepted unchanged. Its ledger keeps its
  form; if the same `stateDir` is later used with `lanes`, the ledger is moved
  into the shared form (names, counters and times only) for the lane with the
  same Keychain item, provided its journal is finished.

## Commands

```sh
claude-rotator seat status
claude-rotator seat import --account work [--apply]
claude-rotator seat import --account personal [--apply]
claude-rotator seat switch --to personal [--apply]
claude-rotator seat next [--apply]
claude-rotator seat switch --auto [--apply]
claude-rotator seat resolve --lane-account <id> [--apply]
claude-rotator seat watch [--once] [--apply]
```

Every command takes `--lane <id>` (the single-lane form's lane is
`default`).

Without `--apply`, `import`, `switch`, `next` and `resolve` only print a plan:
no Keychain item is created or read and no file is written. `status` reads
Keychain item attributes (existence and modification time) only, never
values. Output is one JSON line. A refusal is one JSON line on standard error
with a fixed code; no token, display name, e-mail address or subprocess
message is ever printed or logged. Exit status: `0` done, `1` refused, `2` no
account can be proposed.

### Choosing the next account

`next` reads each stored login, asks the usage endpoint the proxy already uses
for that account's weekly and five-hour usage, and ranks the accounts with the
proxy's own ordering (`reset-first`: the account whose weekly allowance resets
soonest, among those with room; or `required-pace`). With
`selection.modelFamily: "fable"`, that family's weekly limit also counts
toward the 99% line; without it only the common windows do.

An account sitting in a vault item is not used by anyone, so the usage
observed when it last left the lane still describes it. `switch` saves that
reading (value and time) in the ledger, and `next` uses it for an account
whose stored access token has expired (`usage: "last-known"`, with
`observedAt`). A window that has reset since the reading counts as empty: a
weekly window moves on by whole weeks with 0% used, a five-hour window reads
0%. This rests on the account not being used anywhere else while it is in the
vault. A reading is dropped when its account enters the lane (the account in
the lane is always asked directly, never judged by a saved reading), and an
account that leaves the lane without a fresh reading keeps none, so it is
unknown until it is observed again. An account at or above the 99%
line, and an account with neither a fresh nor a saved reading, are never
proposed. When nothing can be proposed, `next` and `switch --auto` return
`no-candidate` (exit status 2). `switch --auto` switches to the proposal, or
reports `unchanged`. It chooses under the `stateDir` lock. `seat watch`
(below) repeats this on its own when a lane approaches its limit.

## Automatic switching (`seat watch`)

`seat watch` is off unless a lane has `auto.enabled: true`:

```json
"auto": { "enabled": true, "threshold": 0.95, "minDwellMs": 1800000, "maxSwitchesPerHour": 2,
  "backoffBaseMs": 60000, "backoffMaxMs": 1800000, "pollMs": 300000 }
```

- `threshold` (default and maximum: the 99% line): the lane moves on when any
  counted window of its account reaches it — the weekly window, the
  five-hour window (with `selection.fiveHourWindow`) and the weekly window of
  `selection.modelFamily`. Accounts at or above it are not moved to either.
  A value above the 99% line is a configuration error.
- `minDwellMs` (default 30 minutes): no move sooner than this after the
  lane's last switch (by hand or automatic).
- `maxSwitchesPerHour` (default 2, at most 12).
- `backoffBaseMs`, `backoffMaxMs` (defaults 1 minute and 30 minutes): the wait
  after a refusal that can be retried, doubling each time.
- `pollMs` (default 5 minutes, minimum 1 minute): time between cycles.

Each cycle reads the lane account's usage the way `next` does. Below the
threshold, or when its usage cannot be read, nothing happens. At or above it,
the next account is chosen as `switch --auto` chooses it and the switch runs
with every check described in *How a switch works* (and the minimum stay and
hourly cap are checked under the same lock). When there is no candidate, the
lane stays where it is; the watch never makes an account go past its limit.

- The list of watched lanes, `pollMs` and the backoff are read when the
  watch starts; restart it after adding a lane or changing them. Each
  operation reads the configuration again.
- `--once` runs one cycle; otherwise it runs until SIGINT or SIGTERM. A
  signal lets the operation in progress finish and stops before the next one;
  a second signal interrupts that operation at its next stage boundary, as it
  would interrupt `switch`.
- Without `--apply` it reads the stored logins and usage and prints what it
  would do (`would-switch`, `below-threshold`, …); it writes nothing.
- It prints one JSON line per lane and cycle — lane id, decision, the lane
  account's highest counted use rounded to two decimals, the account it
  moved from and to, and a refusal code — and, with `--apply`, keeps the same
  lines in `watch-events.jsonl` in `stateDir`. No token, e-mail address or
  display name appears.
- A refusal that leaves nothing to review (`EXPIRY_UNSAFE`,
  `PROFILE_UNAVAILABLE`, `DISPLAY_LOCK_BUSY`, `LOCKED`, `ACCOUNT_BUSY`, a
  Keychain failure, a concurrent change before the first write, an
  unexpected failure (`OPERATION_FAILED`), and the configuration states that
  are refused before the store is read: `INVALID_CONFIG` while the file is
  being edited, `DISABLED` when `auto` was turned off, and
  `INITIAL_IMPORT_REQUIRED`) is retried after the back-off, and keeps being
  retried while it lasts. After a refusal, the lane's state is checked: an
  unfinished journal, a review mark, or a `stateDir` lock whose process is
  gone stops the lane. Anything else that needs a person — quarantine, an
  identity mismatch, an override in `settings.json`, any other refusal —
  stops it too: the reason is written to
  `watch-stop.json` (`watch-stop.<id>.json` with several lanes) and shown by
  `seat status` as `watchStop`. Other lanes go on. The lane is taken up again
  only after `seat resolve` for that lane.
- The watch never refreshes a token. It writes only what `switch` writes (the
  lane's Keychain item, `oauthAccount` in the display file, the vault items,
  the ledger, the journal and the event log) and its own records
  (`watch-events.jsonl`, `watch-stop*.json` and `watch.lock`, which keeps one
  watch per `stateDir`; a lock whose process is gone is replaced).
- It does not install itself anywhere. To keep it running, start
  `claude-rotator seat watch --apply` from a terminal or a service manager of
  your choice. A switch takes `watchMs` (two minutes by default) after the
  lane is written; a service manager that kills the process sooner after
  SIGTERM can stop it in the middle and leave an unfinished journal, which
  then needs `resolve`. Allow it at least `watchMs` plus a minute to exit.

## How a switch works

1. A lock in `stateDir` is taken (`O_EXCL`; a stale lock is never removed by
   `switch` or `import`). A value-free journal entry is written before every
   stage that writes; checks that only read come first, so a refusal before
   the first write leaves nothing to review. An unfinished journal or a
   ledger that needs review blocks `import`, `switch` and `next` until it is
   resolved (see *Recovering from a stop*).
2. The lane's `claudeAiOauth` is compared with the stored copy of the account
   the ledger says is in the lane. A change to other members of the item is
   not a lane write. A different `claudeAiOauth` is accepted as the official
   client's refresh only if it is a newer generation (a different access
   token that expires later, the same subscription fields, no token shared
   with another stored account) **and** the profile endpoint, asked with the
   new access token, returns the outgoing account's UUID (or, when no UUID is
   stored, its e-mail). A profile request that fails (network error, `429`,
   `5xx`) or returns no identity is refused with `PROFILE_UNAVAILABLE`: nothing
   has been written yet, nothing needs review, and the switch can be run again.
   Anything else, including a profile naming another account, is an
   *unexpected lane write*: the observed values are saved to quarantine
   items, the stored copy is left as it was, and the command stops. When a
   vault item is overwritten, its previous content is kept in
   `claude-rotator-seat:previous-<account>` (one generation).
3. With `acceptRefresh`, the outgoing credential must have more than one hour
   left (`EXPIRY_UNSAFE` otherwise), so that the official client's own refresh,
   which it makes close to expiry, does not land between the last comparison
   and the write.
4. The display file lock is taken (see below). The outgoing lane value and
   display identity are saved to the outgoing account's vault item and read
   back. The lane, the display file and the incoming vault item are compared
   again; the journal is written; the clock is read again and the guard
   rechecked; the lane is compared a final time and written only if its
   modification time is still the one just read. Only `claudeAiOauth` is
   replaced; the other members are taken from that final read.
5. Only `oauthAccount` in the display file is replaced. Every other key is
   kept, and the file keeps its permission bits. The rename happens only if
   the file still holds exactly what was read; with `acceptRefresh`, if the
   file changed in between, it is read again (a bounded number of times) as
   long as it still shows the outgoing identity. The display file lock is
   then released.
6. The lane is watched (attributes only) for `watchMs`; a Keychain failure
   while reading attributes is retried a few times. A change that leaves
   `claudeAiOauth` alone is followed. A single refresh of an incoming account
   whose access token had expired is accepted on the same conditions as in
   step 2 (including the profile check) and saved to its vault item; any other
   change is an unexpected lane write. Here, after the lane has been written,
   a profile request that fails is also treated as an unexpected lane write.
7. The ledger records the new owner, generation numbers (local counters, not
   server token generations) and the outgoing account's last usage.

SIGINT and SIGTERM stop the operation at the next stage boundary or watch
interval: the `stateDir` lock and the display file lock are released, and the
journal is left unfinished so that the stop is visible.

### The display file lock

The official client is reported (in public analyses on the Claude Code issue
tracker) to serialize writes to `.claude.json` with a lock directory next to
it, `.claude.json.lock`, in the style of the `proper-lockfile` package: the
holder creates the directory and keeps its modification time fresh, and a
lock older than about ten seconds counts as stale. Seat swap takes the same
directory before writing the lane credential and releases it after the display
file has been replaced, refreshing its modification time every second while it
holds it. It never takes over a lock held by someone else, fresh or stale: it
waits for a few seconds and then refuses with `DISPLAY_LOCK_BUSY` before
anything is written. While it holds the lock it creates nothing in the lane
directory but its own temporary file and the lock directory.

Seat swap remembers the modification time it last set. Each replacement of
the display file prepares its temporary file, compares the display file with
what was read, and only then, immediately before the rename, checks that the
directory still exists with that time and refreshes it; the same check runs
before the lock is released. If a refresh failed, the directory is gone, or it
carries another time, the lock is no longer its own: it stops with
`DISPLAY_LOCK_LOST`, removes its temporary file without renaming it, and
never removes a directory that carries another time. The journal records that
the lock was held (with the process id), and `status` reports it, but no
command ever removes a display file lock it did not just hold: a stale lock
may be taken over by the official client at any moment, and an empty lock
directory cannot be told apart from its replacement.

### Files and Keychain values

All files are written to a temporary file in the same directory, fsynced,
renamed, and the directory is fsynced. Paths are checked lexically before any
filesystem call: the official configuration tree, the home directory's
`.claude.json` (unless it is the configured lane), and the proxy's
configuration, state and data directories are refused; symlinks, foreign
owners and hard links are refused. `settings.json` is only read to see whether
override keys are present.

Values written to the Keychain are JSON in which every character outside
printable ASCII is written as a `\uXXXX` escape, so they read back byte for
byte. `security -w` prints a value that contains other bytes (as the official
client's own item may) as hexadecimal; such output is decoded when it is
hexadecimal that decodes to JSON. Keychain failures are reported as
`KEYCHAIN_FAILED`.

A credential split across more than one Keychain item (a `keychainOverflow`
marker at the top of the lane item or inside `claudeAiOauth`) is refused with
`OVERFLOW_UNSUPPORTED`. The lane is checked for the marker at every read that
decides something: before the switch, at the comparisons before the lane
write, during the watch, at the final check, in `import` and in `resolve`.
Before the lane write the command simply stops; after it, the observed lane is
quarantined.

A quarantine item holds the whole lane item as it was observed, not only
`claudeAiOauth`: any other credentials the official client keeps in the same
item (for example for MCP servers) are in it too. Treat quarantine items with
the same care as the lane itself.

## Coexisting with the proxy

Seat swap uses its own Keychain names (`claude-rotator-seat:<account>`,
`claude-rotator-seat:previous-<account>` and
`claude-rotator-seat:quarantine-<digits>`). The proxy stores accounts as
`claude-rotator:<account>`, so the two never share an item, and seat swap
never reads or writes the proxy's configuration or its accounts. The proxy
service may keep running.

**Do not let the proxy and seat swap hold the same login** (see the note at
the top). Do not import into the proxy (`login`, `use-current`,
`import-current`) a login that seat swap holds.

### Lanes that route through the proxy are refused

While `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`,
`CLAUDE_CODE_OAUTH_TOKEN` or a provider switch is set in the lane's
`settings.json` `env` or in the current environment, `import`, `switch`,
`next`, `resolve --apply` and `watch` refuse with `PROXY_ENV_ACTIVE` (the
switch checks again under the lock, and the watch on every cycle). `status`
and the plans report the key names found, never their values. An unreadable
`settings.json` counts as set.

The reason: with only `ANTHROPIC_BASE_URL` set, Claude Code still uses the
lane's stored login for its own requests (usage, profile, connectors), but
its inference requests go to the proxy, which replaces the credential with
one of its own accounts. The login in such a lane is your own, used together
with the proxy. Moving another account into it would not change the account
used for inference; it would only overwrite your login. Seat swap therefore
never writes to such a lane, and it never edits `settings.json` to remove or
restore the override.

### Remote Control

Remote Control needs Claude Code to talk to `api.anthropic.com` directly, so
it does not work in a lane routed through the proxy, but it does in a seat
swap lane (no override). A switch changes the account of every session that
uses the lane, Remote Control sessions included. What happens to an open
Remote Control connection when the lane's account changes has not been
verified: for a lane you use with Remote Control, keep `auto.enabled: false`,
or expect to reconnect after a switch.

## Running seat swap next to the proxy

You can keep the proxy (its service, port and any relay from other machines)
exactly as it is and give seat swap lanes of their own: separate
`CLAUDE_CONFIG_DIR` directories without the proxy's override. Nothing below
stops or reconfigures the proxy.

Run the seat commands from a terminal whose environment has no override (not
from a shell started inside a session that routes through the proxy): an
override in the environment applies to every lane, so every command that would change a
lane stops with `PROXY_ENV_ACTIVE` and `seat watch` stops every lane.

1. **One trial lane, two accounts, switched by hand.** Create a directory for
   the lane and one for a second account. Log each in with
   `CLAUDE_CONFIG_DIR=<dir> claude` and `/login` (two logins that are not
   registered in the proxy). Check that the lane's `settings.json` has no
   override. Write a configuration with that lane (`configDir`), run
   `seat status`, import both accounts (*Moving from the proxy*, steps 4–5),
   then `seat switch --to <other> --apply`.
   *Check:* `seat status` is healthy and `/usage` in a session of that lane
   shows the other account. *Undo:* switch back with `seat switch`.
2. **Same lane, one watch cycle.** Add `"auto": { "enabled": true }` (in the
   single-lane form as `seatSwap.auto`, next to `lane`; with `lanes`, in the
   lane's entry, not inside its `lane` object), run `seat watch --once` (reads the stored logins and usage, prints what it would do, writes nothing),
   then `seat watch --once --apply`.
   *Check:* the printed decision and `watch-events.jsonl`; `seat status`
   shows no `watchStop`. *Undo:* set `auto.enabled` to `false`.
3. **Optional: keep the watch running.** Start `seat watch --apply` and leave
   it. *Check:* new lines in `watch-events.jsonl` every `pollMs`. *Undo:*
   stop it with Ctrl-C or SIGTERM; it finishes the operation in progress.
4. **More lanes.** Move to the `lanes` form (*Several lanes*): keep the trial
   lane as one entry, add another lane with its own directory and starting
   account, and list the accounts each lane may use.
   *Check:* `seat status` lists every lane and no account appears as the
   lane account of two lanes. *Undo:* keep the lane in `lanes`, set its
   `auto.enabled` to `false` and stop using its directory. A lane that has
   been imported cannot be removed from `lanes`: the shared ledger would no
   longer match the configuration and every command would stop with
   `HUMAN_REVIEW`. Once a `stateDir` has been saved in the `lanes` form it
   cannot go back to the single-lane form (also `HUMAN_REVIEW`); to go back,
   start with a new `stateDir`. Before moving to the `lanes` form, stop any
   running watch and clear a watch stop with `resolve`: the single-lane
   `watch-stop.json` is not carried over to `watch-stop.<id>.json`.

## Moving from the proxy to seat swap

This moves a lane that the proxy currently routes (for example the default
lane) to seat swap and stops the proxy for it. To keep the proxy, use
*Running seat swap next to the proxy* instead.

1. Stop routing Claude Code through the proxy. `claude-rotator uninstall`
   stops the service and restores the `settings.json` of the configuration
   directory it was installed for; it keeps the proxy's registered accounts
   unless `--purge-secrets` is given. `install` and `uninstall` choose that
   directory from `CLAUDE_CONFIG_DIR` in their own environment, not from the
   seat swap configuration: for a lane with `configDir`, run them with
   `CLAUDE_CONFIG_DIR` set to the same directory, then check with
   `seat status` that `proxyEnv.settings` is empty.
2. Make sure the lane is logged in to the account you want to start with
   (`claude`, then `/status`).
3. Log every other account in once, each in its own directory:
   `CLAUDE_CONFIG_DIR=<dir> claude`, then `/login`. Close that session and do
   not start Claude Code in that directory again: the import takes ownership
   of the login.
4. Import while each login is fresh: `import` requires more than 30 minutes
   left on the access token. If an account was logged in a while ago, start
   Claude Code in its directory, ask one short question (which makes the
   client refresh its token), close it, and import right away.
5. Write the seat swap configuration (with a `0700` `stateDir`), run
   `seat status`, then `seat import --account <id> --apply` for the initial
   account first and for each other account after it. If the lane was
   refreshed between two imports, the second one refuses with
   `LANE_SYNC_REQUIRED`; run `seat resolve --lane-account <initial> --apply`
   and import again.
6. Switch with `seat switch --to <id> --apply` (or `seat next` /
   `seat switch --auto --apply`). Leave the sessions idle during the switch
   and the watch. After the switch, ask one session a question first, then
   check `/usage` in each session.

If a switch refuses with `EXPIRY_UNSAFE` because the lane has an hour or less
left, ask the current account a short question so that the client refreshes,
then switch again (the refresh is accepted after the profile check).

## Rolling back to the proxy

1. The account in the lane has its latest login **in the lane**, not in its
   vault item. Bring it into its vault item first: either switch to another
   account (`seat switch --to <id> --apply`), which saves the outgoing account,
   or run `seat resolve --lane-account <current> --apply`, which saves the
   lane's current login for the current account after the profile check.
   Accounts that left the lane earlier hold their latest login in their vault
   items unless they were refreshed by someone else since.
2. Run `claude-rotator install` again, with `CLAUDE_CONFIG_DIR` set as in
   step 1 of the migration for a lane with `configDir`. It writes the proxy
   entries into that `settings.json` and starts the service; from then on
   the seat commands that write (and `next` and `watch`) refuse with
   `PROXY_ENV_ACTIVE`. Check with
   `seat status` that `proxyEnv.settings` lists them.
3. Set `authMode` back to `"proxy"` (or remove the seat configuration). The
   vault items stay in the login Keychain until you delete them with Keychain
   Access. Do not register those logins in the proxy as well (see
   *Coexisting with the proxy*).

## Recovering from a stop

`seat status` never refuses because of a stop. It returns
`"status": "blocked"` with the reasons (`unfinished-journal`,
`unreadable-journal`, `unreadable-ledger`, `review-required`, `locked`), the
journal's stage, command and account, the account the ledger places in the
lane, the accounts that need review, the quarantine items, the modification
times of every item, the `stateDir` lock's process id and whether that
process is alive, the process id that wrote the journal (and whether it is
alive) and whether it held the display file lock, and whether the display file
lock exists, how old it is and whether it is stale (older than ten seconds).

`seat resolve --lane-account <id> --apply` is for after a person has looked at
that state. It reads the lane, asks the profile endpoint with the lane's
access token whose account it is, and continues only if that is `<id>`
(`IDENTITY_MISMATCH` otherwise; `PROFILE_UNAVAILABLE` if the server cannot be
asked right now; `EXPIRY_UNSAFE` if the lane's access token has expired, in
which case ask a question in a session first). It then saves the
lane's login to `<id>`'s vault item (keeping the previous content), puts
`<id>`'s identity in the display file if it shows another one, marks `<id>`
as the lane account in the ledger, clears the review flags and finishes the
journal. A `stateDir` lock is removed only when its process is gone
(`LOCKED` otherwise), and only the lock that was checked. Its name is never
vacated while it may be in use: `resolve` first takes a separate reclaim lock
(`seat.lock.reclaim`, created exclusively), reads the lock again under it, and
unlinks it only if it still holds what was read and its process is still
gone. Another run cannot replace an existing lock, so nothing changes it in
between; a second `resolve` meanwhile is refused with `LOCKED`. If a reclaim
lock is left behind (the `resolve` that took it stopped), everything stays
`LOCKED`: check that no seat command is running and delete `seat.lock.reclaim`
and, if its process is gone, `seat.lock` in `stateDir` by hand. `resolve`
also removes the lane's `watch-stop*.json`, so `seat watch` takes the lane up
again. With several lanes, the journal of each lane is `journal.<id>.json`. A display
file lock is never removed by `resolve`; it is waited for
(`DISPLAY_LOCK_BUSY`).
Quarantine items are kept and listed in the ledger;
delete them with Keychain Access once you no longer need them.

What the stage of an unfinished journal tells you:

| Stage | State of the lane | What to do |
|---|---|---|
| `import-read`, `import-vault`, `import-commit` | Unchanged. The vault item of the account being imported may exist. | Not the first import: `resolve --lane-account <ledger's lane account>`, then, if `status` lists `claude-rotator-seat:<id>` for the account being imported, delete that item with Keychain Access and import it again (otherwise `import` refuses with `VAULT_OCCUPIED`). The first import (no ledger): delete the `stateDir` files and the new vault item and import again. The first import of a new lane when other lanes already share the `stateDir`: keep the shared ledger. If `status --lane <id>` shows `laneAccount` as `null` (the shared ledger has no entry for that lane yet), once no seat command is running (remove a dead `seat.lock` as described above for `LOCKED`), delete only that lane's `journal.<id>.json` and the new vault item, and import again. If it shows a lane account, the import was recorded: do not delete the vault item; run `resolve --lane-account <ledger's lane account> --apply` for that lane. |
| `backup-outgoing`, `compare-lane` | Still the outgoing account. | `resolve --lane-account <outgoing>`. |
| `write-lane` | The outgoing account, or already the incoming one if the stop came right after the lane write. | `resolve --lane-account <incoming>` first; if the server names another account (`IDENTITY_MISMATCH`), `resolve --lane-account <outgoing>`. |
| `verify-lane`, `write-metadata` | Credential may already be the incoming account's; the display file may still show the outgoing one. | `status` shows the lane's modification time; run `resolve` with the account the server confirms (try the incoming one first). |
| `watch-lane`, `commit-ledger` | The incoming account. | `resolve --lane-account <incoming>`. |
| `quarantine`, `review-ledger` | Whatever was observed; the observed values are in quarantine items. | Check `/usage` in a session to see which account the lane holds, then `resolve` with it. |
| `resolve`, `finish` | As named by the interrupted resolve or operation. | Run the same `resolve` again. |

If `resolve` refuses with `DISPLAY_LOCK_BUSY`, look at `status`: `displayLock`
shows whether the lock exists, its age and whether it is stale, and the
journal shows whether this tool held it (`journal.displayLockHeld`) and
whether that process is alive (`journal.alive`). A stale lock that this tool
left behind (or that the journal does not record, when the run stopped
between taking the lock and its next journal entry) is removed by hand:
quit every official client session that uses this lane, check that
`.claude.json.lock` next to the display file is an empty directory, remove it,
and run `resolve` again.

If the lane holds a login that none of the vault items belongs to, or the
ledger is unreadable, log in again with `/login` and start over with a new
`stateDir`.

## Known limits

- The official client does not share the Keychain comparison. A refresh
  forced before expiry (for example after a `401`) between the store's last
  comparison and its write cannot be observed: the outgoing account's newest
  token is then lost and that account needs `/login` again. The one-hour guard
  avoids the client's scheduled refresh but not a forced one. The client is
  believed to use a lock of its own around refreshes (its binary contains the
  name `oauth_refresh.lock`), but where and how is not verified, so seat swap
  does not take part in it.
- The display file lock follows public reports about the official client; it
  has not been verified against every client version. If the client wrote the
  display file without that lock between the last comparison and the rename,
  that write would be lost. The lock check right before the rename and the
  rename itself are separate system calls; a takeover of the lock between
  the two is not detected (a directory lock cannot close that gap).
- A session that still holds the previous account's login can write that
  account's refresh into the lane after the switch; the profile check then
  quarantines it instead of storing it under the wrong account. After each
  switch, check the reset times shown by `/usage` in every session against
  the account you switched to.
- Accounts that share both the account UUID and the e-mail but belong to
  different organizations are not told apart.
- An update between the last read after the watch and the ledger commit is
  not detected by that switch; the next switch compares the lane again.
- The incoming account's vault item is brought up to date only by the next
  switch, `resolve`, or an accepted refresh during the watch.
- If the incoming account's refresh fails, its credential stays expired and
  the one-hour guard refuses to switch away from it (`EXPIRY_UNSAFE`). The
  previous account's latest login is still in its vault item, but the lane has
  to be restored by hand (`/login`).
- A saved usage reading is only as recent as the account's last stay in the
  lane. If someone uses that account elsewhere (another machine, the web), the
  reading is too low until the account is observed again, and a window that
  reset in the meantime is counted as empty although it may not be.
- Whether macOS asks for Keychain access the first time `security` reads or
  updates an item depends on the item's access control and has not been
  verified on every system.
- Two `seat watch` processes started at the same moment over a `watch.lock`
  whose process is gone can both run. Every switch is still decided and
  written under the `stateDir` lock, so they cannot both move a lane or put
  an account in two lanes; their event lines may interleave.
- Values are written through `security -i`, whose input line length may be
  limited. A large lane item (for example one that also holds credentials for
  MCP servers) may fail to be written; the failure is detected when the value
  is read back and the command stops. This has not been checked on a real
  system.
