# Seat swap: switching accounts inside the official client's own login

Status: opt-in, off by default, macOS only. The proxy mode is unchanged.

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

`import` and `switch --to` make no network request, and seat swap never
refreshes a token itself; only `next` and `switch --auto` request usage. The official client keeps refreshing the credential in the lane
on its own schedule (about every eight hours); seat swap accepts those
refreshes and saves them back to the right account.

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
    "stateDir": "<absolute path of an empty directory you own>",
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
- `stateDir` holds the ledger, journal, event log and lock (all `0600`). It may
  not be inside `~/.claude`, the proxy's configuration, state or data
  directories, or this package.
- `accounts`: at least two. The initial account normally takes the current
  lane itself (`"source": "lane"`). Every other account is imported once from
  its own configuration directory, logged in with
  `CLAUDE_CONFIG_DIR=<dir> claude` and `/login`.
- Optional: `acceptRefresh` (default `true`), `marginMs` (default and minimum
  30 minutes), `watchMs` (default 120 s, minimum 60 s), `pollMs` (default and
  minimum 1 s), and `selection: { "order": "reset-first" | "required-pace",
  "fiveHourWindow": true | false }`.

## Commands

```sh
claude-rotator seat status
claude-rotator seat import --account work [--apply]
claude-rotator seat import --account personal [--apply]
claude-rotator seat switch --to personal [--apply]
claude-rotator seat next [--apply]
claude-rotator seat switch --auto [--apply]
```

Without `--apply`, `import`, `switch` and `next` only print a plan: no Keychain
item is created or read and no file is written. `status` reads Keychain item
attributes (existence and modification time) only, never values. Output is one
JSON line. A refusal is one JSON line on standard error with a fixed code; no
token, display name, e-mail address or subprocess message is ever printed or
logged.

`next` reads each stored login, asks the usage endpoint the proxy already uses
for that account's weekly and five-hour usage, and ranks the accounts with the
proxy's own ordering (`reset-first`: the account whose weekly allowance resets
soonest, among those with room; or `required-pace`). An account at or above
the 97% line, an account whose usage cannot be read, and an account whose
stored access token has expired are never proposed. `switch --auto` switches
to the proposal, or reports `unchanged`. There is no background loop.

## How a switch works

1. A lock in `stateDir` is taken (`O_EXCL`; a stale lock is never removed
   automatically). A value-free journal entry is written before every stage;
   an unfinished journal or a ledger that needs review blocks every later
   command, including `status`, until a person has checked the lane, the
   vault items and the quarantine items.
2. The lane credential is compared with the stored copy of the account the
   ledger says is in the lane. A newer generation of that same account (a
   different access token that expires later, the same subscription fields,
   no token shared with another stored account, the same account UUID or
   e-mail in the display file) is accepted as the official client's refresh.
   Anything else is an *unexpected lane write*: the observed values are saved
   to quarantine items and the command stops.
3. With `acceptRefresh`, the outgoing credential must have more than one hour
   left (`EXPIRY_UNSAFE` otherwise). The official client refreshes just before
   expiry, so no natural refresh can land between the last comparison and the
   write.
4. The outgoing lane value and display identity are saved to the outgoing
   account's vault item and read back. The lane, the display file and the
   incoming vault item are compared again; the journal is written; the clock
   is read again and the guard rechecked; the lane is compared a final time
   and written only if its modification time is still the one just read.
5. Only `oauthAccount` in the display file is replaced. Every other key is
   kept, and the file keeps its permission bits. The rename happens only if
   the file still holds exactly what was read; if the official client
   rewrote other fields in between, the file is read again (a bounded number
   of times) as long as it still shows the outgoing identity.
6. The lane is watched (attributes only) for `watchMs`. A single refresh of an
   incoming account whose access token had expired is accepted and saved to
   its vault item; any other change is an unexpected lane write.
7. The ledger records the new owner and generation numbers (local counters,
   not server token generations).

All files are written to a temporary file in the same directory, fsynced,
renamed, and the directory is fsynced. Paths are checked lexically before any
filesystem call: the official configuration tree, the home directory's
`.claude.json` (unless it is the configured lane), and the proxy's
configuration, state and data directories are refused; symlinks, foreign owners and hard links are refused.
`settings.json` is only read to see whether override keys are present.

A credential split across more than one Keychain item (`keychainOverflow`)
is refused with `OVERFLOW_UNSUPPORTED`.

## Coexisting with the proxy

Seat swap uses its own Keychain names (`claude-rotator-seat:<account>` and
`claude-rotator-seat:quarantine-<digits>`). The proxy stores accounts as
`claude-rotator:<account>`, so the two never share an item, and seat swap
never reads or writes the proxy's configuration or its accounts. The proxy
service may keep running.

While `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`,
`CLAUDE_CODE_OAUTH_TOKEN` or a provider switch is set in the lane's
`settings.json` `env` or in the current environment, Claude Code does not use
its stored login, so moving it would change nothing. `status` and the plans
report the key names found (never their values), and `import` and `switch`
refuse with `PROXY_ENV_ACTIVE`. An unreadable `settings.json` counts as set.

## Moving from the proxy to seat swap

1. Stop routing Claude Code through the proxy. `claude-rotator uninstall`
   stops the service and restores `~/.claude/settings.json`; it keeps the
   proxy's registered accounts unless `--purge-secrets` is given.
2. Make sure the default lane is logged in to the account you want to start
   with (`claude`, then `/status`).
3. Log every other account in once, each in its own directory:
   `CLAUDE_CONFIG_DIR=<dir> claude`, then `/login`. Close that session and do
   not start Claude Code in that directory again: the import takes ownership
   of the login.
4. Write the seat swap configuration, then run `seat status`, and `seat import
   --account <id> --apply` for the initial account first and then for each
   other account.
5. Switch with `seat switch --to <id> --apply` (or `seat next` / `seat switch
   --auto --apply`). Leave the sessions idle during the switch and the watch.
   After the switch, ask one session a question first, then check `/usage`
   in each session.

## Rolling back to the proxy

1. Optionally switch the lane back to the account it started with.
2. Run `claude-rotator install` again. It writes the proxy entries into
   `~/.claude/settings.json` and starts the service; from then on `seat import`
   and `seat switch` refuse with `PROXY_ENV_ACTIVE`.
3. Set `authMode` back to `"proxy"` (or remove the seat configuration). The
   vault items stay in the login Keychain until you delete them with Keychain
   Access; they hold the latest copy of each account's login.

## Known limits

- The official client does not share the lock. A refresh forced before expiry
  (for example after a `401`) between the store's last comparison and its
  write cannot be observed and can be lost.
- A session that still holds the previous account's login can write that
  account's refresh into the lane after the switch. Without using the token,
  seat swap cannot tell whose lineage a token belongs to; the forward-refresh
  conditions only reduce the chance of a mix-up. After each switch, check the
  reset times shown by `/usage` in every session against the account you
  switched to.
- An update between the last read after the watch and the ledger commit is
  not detected by that switch; the next switch compares the lane again.
- The incoming account's vault item is brought up to date only by the next
  switch (or by an accepted refresh during the watch).
- If the incoming account's refresh fails, its credential stays expired and
  the one-hour guard refuses to switch away from it (`EXPIRY_UNSAFE`). The
  previous account's latest login is still in its vault item, but the lane has
  to be restored by hand (`/login`).
- Whether macOS asks for Keychain access the first time `security` reads or
  updates an item depends on the item's access control and has not been
  verified on every system.
