---
displayName: Review queue digest
worker: foreman
triggers:
  - provider: schedule
    event: cron_fired
    schedule:
      cron: "0 8 * * 1-5"
---
List the open pull requests or merge requests of the factory that wait for a human: change requests at an approval gate, blocked issues, and change requests whose CI failed.
For each one, give the issue, the change-request link, the risk result, and what the human must decide.
When nothing waits for a human, say so in one line.
