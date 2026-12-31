# Changelog

## Unreleased

- Cards that wait or run on another computer no longer delay the planner while an account is idle on this one.
- The board waits for checks before review in repositories where it merges work.
  Use `agent-board status` to see which commit is waiting.
- A line of the accounts says how many agents work at once and where new cards stop:
  `claude: cards, 3 at once, start until 70%, keep 20%`. The board adds no margin of its own any more.
- The prompts are less than half as long, and later messages of a thread do not repeat them.
- Rules can be for one kind of card only, under the headings `# ours`, `# others` and `# reviews`.
- `agent-board add` no longer refuses a long card. The planner is asked to aim for 100 words.
- Comments on a card show its pull request once.
- From the second review on, reviewers put suggestions under *Next*. Only wrong
  results, data loss, regressions, failed checks and open findings delay a card.
- A safety refusal sends work or a review to another eligible account immediately.
