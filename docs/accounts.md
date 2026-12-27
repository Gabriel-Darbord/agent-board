# Accounts and settings

## Name the accounts

Each account in `config.json` is a subscription that is signed in to T3 Code. Its
name is yours to choose. Cards use it in `accounts`.

| Setting | Meaning |
| --- | --- |
| `instance` | The id of the provider instance in T3 Code: `claudeAgent` and `codex` are the first ones of Claude and Codex |
| `provider` | `claude` or `codex`. A review goes to another provider than the author's when it can |
| `model` | The model, as T3 Code names it |
| `options` | The options of that model, such as its effort |

`agent-board accounts` shows what each one has used. "No usage" means that
`instance` is wrong, or not signed in.

## Share out the accounts

A card that a limit stops costs more than time: hours later, its agent has to
read its whole context again. So start only what an account can finish, with
these settings of each account in `config.json`:

| Setting | Meaning |
| --- | --- |
| `slots` | Cards at once on this computer. 0: none |
| `sessionMax` | Above this percentage of the session limit, no card and no review starts |
| `weeklyMax` | Above this percentage of the weekly limit, no card starts; those under way go on, reviews included. 0: the account only reviews |
| `weeklyReserve` | The last percentage of the week, which the board never uses: it stops its agents there |
| `reviewer` | `true`: takes cards only when no other account has room |

Count the slots from what one agent uses in an hour. When the agents of an
account reach its session limit in one hour out of five, it has five times too
many slots.

## Limits and failures

A card keeps its thread and its place through a limit. The [cards](cards.md) page
says how it goes on.

## Other settings

`config.json` is read at every look. Only a change of `board` needs a restart, with
`install`.

| Setting | Meaning |
| --- | --- |
| `board` | The owner and the number of the project, and the repository of the issues |
| `paused` | `true` stops new cards, new reviews and the planner. The others finish |
| `maxThreads` | Agents at once on this computer, all accounts together |
| `reviewRounds` | How often a review can send the work back. 0: no review, and all work waits in *To merge* |
| `lands` | Repositories whose reviewed work is merged, besides those of the board's owner |
| `sends` | Repositories of others, where agents open pull requests. `true`: any on GitHub |
| `rules` | A file, or a list of files, that every author and reviewer gets |
| `planner` | [Who writes new cards](planner.md) |
| `machine`, `machines` | [Several computers](computers.md) |

`lands` and `sends` take owners, or repositories as `owner/name`.

What you start in a thread after the board stopped it goes on, whatever `weeklyReserve` says.
