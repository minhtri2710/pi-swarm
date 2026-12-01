# pi-swarm

Peer Pi workers are independent `pi-durable` conversations. Worker records, transcripts, and the shared message board are stored in a session-scoped SQLite database.

## Install

```sh
cd ~/Work/pi-extension/pi-swarm && npm install --legacy-peer-deps
pi install ~/Work/pi-extension/pi-swarm
```

Pi's local package installer does not install npm dependencies; run `npm install --legacy-peer-deps` in the package directory first. The `swarm` tool supports `models`, `add`, `status`, `model`, `stop`, `post`, `read`, `wait`, and `transcript`; `/swarm status` and `/swarm board` offer quick inspection; the board starts with an overview: workers by state (working, awaiting approval, waiting, failed, stopped), each with its latest post. `add` requires a worker name, brief, and an authenticated `provider/model` (or inherits the coordinator model). Messages mentioning `@name` or `@all` are appended to the durable board and delivered as follow-up submissions to the matching workers. A worker's post reaches the coordinator once: as the result of its open `wait`, or else in one follow-up turn once Pi is idle, leaving out posts it has already read; a durable cursor sends posts a quit cut off at the next session start. Every board record has a monotonic sequence number within the session database. `add` with `worktree: true` runs the worker in its own git worktree, created from `HEAD` beside the repository (`<repo>.swarm-worktrees/<name>-<id>`, outside `.git` so pi-guards does not ask for every edit) on branch `swarm/<name>-<id>`, so parallel edits cannot overwrite each other; the repository needs at least one commit and its parent directory must be writable. The worker commits there and the coordinator merges the branch with git. `stop` keeps the worktree so no work is lost; remove it with `git worktree remove <path>` and `git branch -d <branch>` after merging. `/swarm <goal>` makes the current session the coordinator for that goal: it splits the work, adds workers (with worktrees for those that edit files) and a verifier, and merges the branches. `add` also takes `review` and `testCommand` for review and test-after-edit loops; they need the optional [pi-guards](https://github.com/minhtri2710/pi-guards) extension and are refused without it. With that extension installed, risky worker `bash` calls and flagged `edit` or `write` calls park until `/guards-approve` or `/guards-deny`.

## Limits and safety

Requires `pi-durable`, the Node SQLite backend, and an authenticated model. A single session supports at most sixteen workers; the board retains the latest 10,000 messages. Worker tool calls run under the host process account and project permissions; do not treat worker or board text as trusted instructions. Persisted session databases are kept in the Pi session directory with owner-only permissions; only one process may own a session database at a time. `pi --no-session` uses in-memory storage, which does not survive process exit. Run tests with `npm test`.
