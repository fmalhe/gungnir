Start a fresh review. Give the reviewer only:

- the issue text,
- the diff against the base branch (`git diff <base>...HEAD`) and the head commit,
- the build and test output,
- the findings of the last rejected review round, when there are any.

Do not give the reviewer the implementer's conversation or the other reviews.

Ask the reviewer to return its verdict in the JSON shape from its worker instructions. Record the verdict and the commit that it reviewed.
