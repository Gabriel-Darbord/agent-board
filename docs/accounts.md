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

## Choose how each account is used

One issue of the board says it for every computer, and counts within a minute.
Change it with a command:

```sh
agent-board use codex reviews                 # codex only reviews from now on
agent-board use codex 1 at once               # one agent at a time, the rest of its line stays
agent-board use claude "cards, keep 20%"      # claude takes cards, and keeps 20% of its week for you
agent-board use claude off                    # its agents stop, and go on once it is used again
agent-board use                               # how each one is used, and what is left of it
```

The first change creates the issue, in Ideas, with that line alone. You can also edit it on GitHub, from a
phone for instance. It has one line for each account:

````
```accounts
claude: cards, 3 at once, start until 70%, keep 20%
codex: reviews, 1 at once
```
````

| Use | Meaning |
| --- | --- |
| `cards` | Works on cards and reviews |
| `spare` | The same, but takes a card only when no `cards` account has room |
| `reviews` | Only reviews. The cards it already has go on |
| `off` | Nothing. Its agents stop, and go on once it is used again |

After it come the parts you need, in any order. What a line leaves out follows
`config.json`, described next:

| Part | Meaning | In `config.json` |
| --- | --- | --- |
| `3 at once` | Agents at the same time, on each computer that has slots for this account | `slots` |
| `start until 70%` | No card starts once this much of the week is used. Those under way go on | `weeklyMax` |
| `keep 20%` | The last percentage of the week, which the board never uses | `weeklyReserve` |

A line that cannot be read is not followed, and a comment on the issue says why.

## Share out the accounts

A card that a limit stops costs more than time: hours later, its agent has to
read its whole context again. So start only what an account can finish, with
these settings of each account in `config.json`, on each computer:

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
| `reviewRounds` | How many rounds of fixes a review can request. The same limit applies separately to failed workflows before each review. With zero, work waits for a person without a review |
| `lands` | Repositories whose reviewed work is merged, besides those of the board's owner |
| `sends` | Repositories of others, where agents open pull requests. `true`: any on GitHub |
| `rules` | A file, or a list of files, that authors and reviewers get. See below |
| `planner` | [Who writes new cards](planner.md) |
| `machine`, `machines` | [Several computers](computers.md) |

`lands` and `sends` take owners, or repositories as `owner/name`.

Every agent reads the rules at each card, so keep them short. What stands under one
of these headings goes only to the cards it is for:

| Heading | Cards |
| --- | --- |
| `# ours` | Work that the board merges |
| `# others` | Work sent to repositories of others |
| `# reviews` | Reviews of others' pull requests |
| `# all` | All of them again |

What you start in a thread after the board stopped it goes on, whatever `weeklyReserve` says.
