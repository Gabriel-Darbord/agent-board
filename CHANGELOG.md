# Changelog

## Unreleased

- The board waits for checks before review in repositories where it merges work.
  Use `agent-board status` to see which commit is waiting.
- Work and review prompts ask agents to search files first and read the end of long logs.
- From the second review on, reviewers put suggestions under *Next*. Only wrong
  results, data loss, regressions, failed checks and open findings delay a card.
- A safety refusal sends work or a review to another eligible account immediately.
