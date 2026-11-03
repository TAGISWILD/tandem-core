Shared hooks for every Tandem bare repo, installed via `core.hooksPath`
(set by `git-http init-repo`), so updating the image updates every repo.

- `pre-receive`: ref policy (agents only push to their own staging refs) and
  the genesis `.gitattributes` rule.
- `post-receive`: `git-http enqueue`, which records `git.ref.updated` and
  queues agent staging pushes for the merge queue.
