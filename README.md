# agent-board

Takes cards from a GitHub Project, has agents work on them in
[T3 Code](https://github.com/pingdotgg/t3code), and keeps them going across usage
limits. It is a plain program: it uses no model, so it runs on when every account
is at its limit.

```mermaid
flowchart LR
    you["You"] --> ready
    planner["Planner,<br/>an agent"] --> ready["Ready"]
    ready --> working["Working:<br/>one agent does it,<br/>another reviews it"]
    working -- "usage limit" --> limited["Limited"]
    limited -- "reset" --> working
    working -- "a question" --> needs["Needs you"]
    needs -- "your answer" --> working
    working -- "your repository" --> done["Done:<br/>merged"]
    working -- "somebody else's" --> merge["To merge"]
    merge -- "merged there" --> done
    done -. "what could come next" .-> planner
```

## The board

A card is an issue, and describes a whole project or a whole new ability of one.
The dispatcher looks at the board and at T3 Code once a minute.

| Column | Meaning | Who moves a card there |
| --- | --- | --- |
| Ideas | Not started | You, or a planner |
| Ready | An agent takes it as soon as an account has room, from the top | You, or a planner |
| Working | An agent works on it or reviews it, or the board waits for checks | The dispatcher |
| Limited | Waits for a usage limit to reset, then goes on alone | The dispatcher |
| Needs you | Its last comment, or its T3 thread, says what for | The dispatcher |
| To merge | Reviewed, in a repository of somebody else. Once it is merged there, the card goes to Done; when a maintainer writes there or it conflicts, back to Working | The dispatcher |
| Done | On the default branch, or not wanted any more | The dispatcher; or you, by moving the card or closing the issue |

In repositories where the board merges work, the author reports after pushing.
The board waits for CI and asks the author to fix failed checks. Run
`agent-board status` to see which cards are waiting.

Authors and reviewers search files first and read long logs from the end.
From the second review on, only errors, data loss, regressions, failed checks
or unresolved findings send work back. Other suggestions go under *Next*.

If a provider’s safety filter refuses work or a review, the board tries
another eligible account immediately.

## Start

You need Node 24, a running T3 Code (tested with 0.1.17), and `gh` signed in with
the `project` permission.

The code and your board are apart. Your board is a GitHub Project, a repository
for its issues, and a folder with your settings.

**Keep the repository of the cards private.** Agents do what its issues and their
comments say, on your computer. In a public one, anybody could write to them.

1. On GitHub, create an empty private project, and a private repository for the
   cards.
2. Get the code, and copy the example as the folder of your board:

   ```sh
   git clone https://github.com/Gabriel-Darbord/agent-board
   cp -R agent-board/example board     # `board` must not exist yet
   ```

3. In `board/config.json`, name your project, your repository and
   [your accounts](docs/accounts.md#name-the-accounts) of T3 Code. `rules.md` is what every agent has to follow. `planner.md` is for
   [the planner](docs/planner.md), which is off until `config.json` names it.
4. In the folder `board` (on Windows, in Git Bash):

   ```sh
   alias agent-board="node '$PWD/../agent-board/bin/agent-board.ts'"
   agent-board setup     # gives the empty project its columns
   agent-board status    # says what would start, changes nothing
   agent-board install   # macOS and Windows: keeps it running, from each login
   ```

   To try it without installing anything, use `agent-board run` instead of
   `install`: it works until you stop it. On a Mac with a battery, it starts no card
   without [the guard](docs/computers.md#the-battery-of-a-laptop), which comes with
   `install`.

5. Write an issue with [a card block](docs/cards.md#write-a-card), add it to the
   project, and move it to Ready.

Commands work on the board in the current folder, or in the one that
`AGENT_BOARD_HOME` names. You can keep that folder in the repository of the cards:
its `.gitignore` leaves out `state`, which belongs to one computer.

## Read more

- [Cards](docs/cards.md): how to write one, and its way from Ready to a merged branch.
- [The planner](docs/planner.md): how and when new cards are made.
- [Accounts and settings](docs/accounts.md): choose what each subscription is used for, and change it at any time.
- [Computers](docs/computers.md): several computers, and the battery of a laptop.
- [Repositories](docs/repositories.md): protect their default branch, and merge updates of dependencies.

## What it does not do

- It runs agents only through T3 Code, and reads cards only from GitHub.
- It merges only on GitHub. Elsewhere, the reviewed branch waits for you.
- `install` does not know Linux: keep `agent-board run` running another way.
- It does not limit what an agent can do on your computer: T3 Code's own
  permissions decide that.
