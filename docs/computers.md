# Computers

`agent-board install` keeps the dispatcher running from each login, on macOS and
Windows. It runs a copy of the code, in `state/app` of the board's folder: run it
again after an update. `uninstall` stops it, and lets go on what the guard paused.
The log is `state/log`. To move the folder of the board, run `uninstall` first,
and `install` in the new place.

No new card starts while the computer is overloaded, which means more tasks than
cores over five minutes (on Windows, processors almost fully busy for a minute),
or while the battery of a Mac is below 30%. The cards that have started go on.

## Several computers

Each computer that runs cards has its own T3 Code, its own dispatcher and its
own copies of the repositories, at the paths the cards name. All of them read
the same board, and each card has one computer:

- The first one has no name, and takes the cards that name no `machine`. Its
  `config.json` lists the others: `"machines": { "pc": { "wake": ["/path/of/a/program"] } }`.
- Another one has its name in its own `config.json`, `"machine": "pc"`, and takes
  the cards with `machine: pc` in their block. Give it no `planner`.

`wake` is optional: a program that wakes that computer when it has a card to
start or under way, at most once an hour for the same cards, and once a day while
one waits in *To merge*. A Windows computer
then stays awake until its cards are over. Slots count for one computer, so
share them out when two use the same account; the limits of an account are read
on both.

To send a card to another computer, change its `machine`, then move it to Ready.
The first computer stops its agent and forgets the card, which starts afresh on
the other one, on a new branch. Work that is already merged is finished where it
is: wait until the card is Done.

Two computers do not know each other's cards as well as their own. A card waits
for one on another computer that `touches` the same files while that one is in
Working, Limited or Needs you, or is above it in Ready. Two that start within
the same minute can still meet, and the later one then has a rebase to do.

## The battery of a laptop

Agents that run tests can use more power than a charger gives, and the battery
then empties on the charger. `install` also starts a guard, on macOS, that works
without any agent, account or network: launchd runs it every 30 seconds, apart
from the dispatcher.

| Battery | What the guard does |
| --- | --- |
| Below 20% | Pauses what uses the processor: the commands of agents and of terminals, what they left behind, servers such as Ollama, containers and their virtual machine |
| Below 10% | Also pauses every agent (Claude Code, Codex, OpenCode) with all it started, and applications that use the processor |
| 30% | Lets everything go on |

The application T3 Code, Tailscale, SSH and the system are never paused, so you
can still reach the computer. A terminal waits with the command it runs: open
another one. A command that was paused for long can end with a timeout:
its agent runs it again. No new card starts when the guard does not run.

```sh
agent-board guard 15     # says what it would pause at 15%, changes nothing
```
