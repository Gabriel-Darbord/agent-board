# The planner

Cards come from you, or from a planner. The planner is an agent session that
reads what the finished cards say and writes the next cards, so that the board
does not run dry. It does none of their work.

You can always write a card yourself, at any time: the planner is optional.

## When it starts

The dispatcher looks at the board once a minute. It first starts the cards that
can start. Then it decides whether to plan:

```mermaid
flowchart TD
    look["Every minute: start the cards that can start"] --> ready{{"Fewer than 3 cards of this<br/>computer left in Ready?"}}
    ready -- no --> wait["Look again in a minute"]
    ready -- yes --> pause{{"Is the pause after the<br/>last planner over?"}}
    pause -- no --> dry{{"Is the board dry, and the last<br/>start at least 1 hour ago?"}}
    dry -- no --> wait
    pause -- yes --> free{{"Does an account of the planner<br/>have a free slot and room<br/>in its limits?"}}
    dry -- yes --> free
    free -- no --> wait
    free -- yes --> start(["Start one planner"])
```

The pause depends on how the last planner ended:

| The last planner | Pause |
| --- | --- |
| wrote a card for Ready | 4 hours, or `hours` in `config.json` |
| wrote none, or only questions | 1 day |
| failed, or was stopped | 1 hour |

The board is *dry* when the last planner wrote a card for Ready, and no card is left to
start or under way on this computer. Cards at a usage limit and those of other
computers do not count: they leave accounts idle here.

No planner starts while the board is paused, while another planner runs, or while
the computer takes no new card: it is overloaded, its battery is low, or its
battery guard does not run. With several computers, give a `planner` only to the
first one.

## How it makes a card

```mermaid
flowchart TD
    done["Finished cards:<br/>Next and Friction in their comments"] --> planner(["Planner"])
    brief["Your brief:<br/>where ideas come from, and their order"] --> planner
    ideas["Issues that you put in Ideas"] --> planner
    planner --> check["Look at what exists, and find a check<br/>that decides when the work is right"]
    check --> may{{"Does the brief let<br/>agents start it?"}}
    may -- "no: a person decides" --> question["Ideas, with a question"]
    may -- yes --> valid{{"agent-board add:<br/>can this card start?"}}
    valid -- "no: it says why" --> check
    valid -- yes --> ready["Ready"]
    question -- "your answer, in a comment" --> planner
    ready --> work["An agent does the work,<br/>another one reviews it"]
    work --> done
```

- It writes two or three cards at a time. A card is a whole project or a whole
  new ability, never a small task unless the brief asks for it.
- A card needs a check that does not depend on its author's opinion, such as an
  official test suite or another implementation. Without one, the planner
  chooses something else.
- `agent-board add` refuses a card for Ready that could not start. The planner
  is asked to aim for 100 words.

## Set it up

```json
"planner": { "folder": "~/ideas", "brief": "planner.md" }
```

- `folder` is where the session works.
- `accounts` are those it may use. Without it: those that [take cards](accounts.md#choose-how-each-account-is-used).
- `brief` is a file beside `config.json`. It says where ideas come from, which of
  them agents may start at once, and which need a person.
  [An example](../example/planner.md) is there to start from.

A card that needs a person goes to Ideas, with a first line that starts with
`Question:`. Answer in a comment: the next planner does what you say. Any other
issue that you put in Ideas without a `card` block is an idea for the planner to
complete.

The planner uses two commands, and so can you:

```sh
agent-board add Ready "<title>" < body.md
agent-board move <number> Ready
```
