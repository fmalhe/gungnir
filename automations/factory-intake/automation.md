---
displayName: Factory issue intake
stage: triage
triggers:
  - provider: github
    event: issue_labeled
    filter:
      labels:
        in:
          - factory
  - provider: gitlab
    event: issue_labeled
    filter:
      labels:
        in:
          - factory
---
Pick up the issue that just received the `factory` label and start the blueprint at the triage stage.
Record the issue title and body as they are now, so a later edit of the issue text can be detected.
Link the pull request or merge request back to the issue.
