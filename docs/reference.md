# pi-swarm reference

For people who already use pi-swarm and want the details. New here? Start with the [README](../README.md).

- [Words used here](#words-used-here)
- [Commands and shortcuts](#commands-and-shortcuts)
- [The plan](#the-plan)
- [The board](#the-board)
- [When a swarm gets stuck](#when-a-swarm-gets-stuck)
- [When a model fails](#when-a-model-fails)
- [Messages and who gets them](#messages-and-who-gets-them)
- [Goals and tasks](#goals-and-tasks)
- [Adding and stopping workers](#adding-and-stopping-workers)
- [Branches and folders](#branches-and-folders)
- [Checking the work](#checking-the-work)
- [Tools, MCP servers and project rules](#tools-mcp-servers-and-project-rules)
- [Coordinator actions](#coordinator-actions)
- [Worker actions](#worker-actions)
- [Tokens and cost](#tokens-and-cost)
- [Limits and storage](#limits-and-storage)
- [Working on pi-swarm](#working-on-pi-swarm)

## Words used here

- **Coordinator**: your own Pi session. It plans, hands out work, reads reports and merges.
- **Worker**: an agent with its own conversation, started by the coordinator. It keeps running while you talk to the coordinator.
- **Brief**: the task text a worker starts with.
- **Post**: a message on the board that the coordinator, the workers and you share.
- **Verifier**: a worker that checks the others. It is usually *blind*: it sees only its brief and posts that name it, so nobody's reasoning sways it.
- **Worktree**: a second checkout of your repository in another folder, on its own branch.
- **Integration branch**: a branch where the workers' branches are merged and checked before they reach yours.

You talk to the coordinator in plain words ("add a worker for the docs", "stop emails and clean up"). The action names below are what it calls for you.

## Commands and shortcuts

| Command or key | Effect |
| --- | --- |
| `/swarm <goal>` | Makes this session the coordinator and asks it for a plan |
| `/swarm`, `/swarm board`, `alt+s` | Opens the board |
| `/swarm status` | Shows each worker's state, model, tokens and cost, and the session's latest run records |
| `/swarm triage`, `alt+t` | Opens the stall view |
| `alt+x` | Hides the short list under the editor until the next post |

Without the interactive screen, `/swarm board` prints the workers by state and the last 30 posts.

After `/swarm <goal>`, the coordinator cannot add workers until you approve a plan. This holds even if you cancel the plan or reopen the session before the approval dialog. Without a screen no plan can be shown, so a plan is refused there and workers can be added directly.

The coordinator reaches its swarm tools through code mode or tool search, Pi tools that are both off by default. Turn one on with `"defaultTools": ["+codemode"]` or `"+tool_search"` in Pi's settings. Pi also turns code mode on by itself for some MCP servers.

## The plan

```text
╭─ Swarm plan ─────────────────────────────────────────────────────────────╮
│ Goal: Add paging to the items API                                        │
│ Coordinator: anthropic/claude-opus · Workspace: 1 worktree, the rest in  │
│ the repository · Merge: the coordinator merges each branch · Estimate:   │
│ $1.50 for 1 of 2 members (no price for the rest)                         │
├──────────────────────────────────────────────────────────────────────────┤
│ ▸ api          │ api                                                     │
│   verifier     │ Model: anthropic/claude-sonnet                          │
│                │ Thinking: high                                          │
│                │ Tools: default                                          │
│                │ Workspace: worktree                                     │
│                │ Estimated cost: ~$1.50                                  │
│                │                                                         │
│                │ PROBLEM: the API has no paging, so large lists time     │
│                │ out.                                                    │
│                │ OUTCOME: cursor paging on /items with tests.            │
│                │ DONE MEANS: npm test passes and a 10k list returns in   │
│                │ pages of 100.                                           │
│                │                                                         │
├──────────────────────────────────────────────────────────────────────────┤
│ ↑/↓ select · pageUp/pageDown scroll · e edit brief · enter start         │
│ escape/ctrl+c cancel                                                     │
╰──────────────────────────────────────────────────────────────────────────╯
```

The plan shows the goal, the coordinator's model, how the work is merged, the estimated cost and any warning. Below that the workers are listed on the left, and the selected one on the right: model, thinking, tools, workspace, estimated cost and the whole brief. A narrow terminal stacks the two.

| Key | What it does |
| --- | --- |
| `↑` `↓` | Choose a worker |
| `pageUp` `pageDown` | Scroll the brief |
| `e` | Edit the brief in an editor, then return to the plan |
| `enter` | Start every worker, or none if one cannot start |
| `escape` | Start nothing. The coordinator is told to ask you what to do |

A UI that cannot draw the pane, such as RPC, asks the same in dialogs: **Start**, **View a brief**, **Edit a brief** and **Cancel**, with each brief in the list shortened to one line that keeps its DONE MEANS part.

Names, tools and the number of workers are checked before you see the plan. The models you see are the models that start.

The cost comes from the coordinator's token guess and each model's price. Members without either are left out, and the plan says so.

A blind verifier with no model of its own avoids the builders' providers and model families. It looks in the levels first (its own level or `hard`, then `medium`), then at any model you are signed in to. It takes one that is not cooling down when there is one, else the one that is back soonest. If none fits, the plan warns you.

### Briefs

The coordinator is asked to write each brief as a problem, not a recipe, in four parts:

- **PROBLEM**: what is wrong or wanted, and why.
- **OWNS**: the files or area the worker changes.
- **MUST NOT TOUCH**: what others own or the goal forbids.
- **DONE MEANS**: the check that ends the work.

Workers are told to stay inside what they own, say so when the brief is wrong, cite files with line numbers, and never weaken a test to make it pass.

## The board

![The board showing all six worker states](images/board.png)

The board covers the whole terminal and follows its size. From top to bottom: the header, the workers (the roster), the posts, and the selected post.

On a wide and tall screen the header shows the approvals waiting, the check of the merged work, and the goal with each group's progress. On a small screen it shrinks to at most four lines with the goal and each group's count.

### Worker states

The board shows pixel bees in terminals that support the Kitty image protocol and character bees elsewhere. To use character bees even in a supported terminal, set `terminal.showImages` to `false` in Pi's `settings.json`.

| Bee | State | Meaning |
| --- | --- | --- |
| Gold | working | Busy; the card shows for how long and with which tool |
| Orange, `!` | approval | A command waits for your answer (needs pi-guards) |
| Blue, asleep | paused | Out of quota or rate limited |
| Red | failed | Its last run failed; the card says why |
| Brown, `z` | waiting | Idle, or waiting for a post |
| Gray | stopped | Stopped; its conversation can still be read |

The coordinator's bee wears a crown. Cards are ordered: coordinator, busy or failed workers, waiting ones, stopped ones.

### Keys

| Key | Effect |
| --- | --- |
| `tab` | Next section |
| Arrow keys, `pageUp`, `pageDown` | Move or scroll |
| `enter` | On a worker: show only its posts, again for all. Elsewhere: hide or show the message |
| `space` | Give the message more room and show briefs in full |
| `/` | Search posts by text, author or recipient. On the roster: search workers by name or model |
| `p` | Show one author's posts, then the next author's |
| `f` | Follow new posts, on or off |
| `z` | Give the current section the whole screen |
| `i` | Show or hide the details: context use, cost, and when the stall check last ran |
| `t` | Show the selected worker's conversation |
| `g` | Show who writes to whom |
| `a`, then `y` | Read a waiting command to its end, then allow it |
| `d` | Deny a waiting command |
| `@` | Write a post as `user`; `enter` sends it, `escape` cancels |
| `n` | Ask the selected member for its status or blocker |
| `c` | Compact (summarize) the selected member's conversation to free context |
| `x`, then `y` | Stop the selected worker |
| `escape` | Leave the zoom, then close |

These are Pi's default keys; moving, paging, confirming and closing follow your own key settings.

A `── new ──` line marks the first post the selected member had not read when you opened the board. In a search, `enter` keeps the words and `escape` clears them.

### Who writes to whom

`g` draws the members who talk, with one line per pair and the number of posts. `←` and `→` step through the posts, `space` plays them, and `l` returns to now. The drawing holds up to six members; a list of pairs is always shown below it.

### Outside the board

While workers run, the status bar counts them, and a short list under the editor shows up to five workers with their state, context use, cost and latest post.

## When a swarm gets stuck

![The stall view: one worker repeats a failing command, another has not answered a post](images/triage.png)

Every three minutes a check looks for trouble. It follows fixed rules and never calls a model. It reports when:

- a worker makes the same failing tool call three times in a row;
- nobody is working and workers are blocked on each other in a circle; the report names them;
- nobody is working and the coordinator has unread posts;
- nobody is working and a worker never answered a post that names it;
- nobody is working and the board is quiet; the report names the tasks in review and the ones still open.

The report is a `[stall]` post, to the coordinator or to the worker that owes an answer. If that worker still does not answer, the coordinator is told.

One problem is reported at most three times. The check rests when the work is finished or after five checks with nothing new, and starts again with the next post.

The stall view lists the stuck member first, with the reason and who waits for it. Its keys:

| Key | Effect |
| --- | --- |
| `↑` `↓` | Select a member |
| `u` | Hand the member its outstanding posts. Workers do not get their briefs or previously delivered messages again. |
| `n`, `c`, `t`, `x` then `y` | As on the board |
| `pageUp`, `pageDown` | Scroll the list or the conversation |

## When a model fails

Pi first retries on the same model. If a temporary error remains, such as a rate limit, a used-up quota or a server error, the worker moves to another model of the same level and continues the same conversation.

**Levels** are lists of models for easy, medium and hard work. [pi-utils](https://github.com/minhtri2710/pi-utils) keeps them in presets, and a level uses the active preset until all its models there are out of quota. To add a model to the active preset:

```text
/utils level hard add provider/model
```

A worker switches only if its current model is in a level, and only to models of the levels that list it. It skips models you are not signed in to and those it has just tried.

A blind verifier also skips the builders' providers and model families. When its own levels have nothing left, it goes on to the other levels, harder ones first. If only the builders' models remain, it pauses rather than check them with a model like their own.

These errors never switch models: a stopped run, a bad request (400, which includes a provider refusing the content), and sign-in errors (401, 403).

When no model is left, the worker is **paused** for a quota or rate limit, or **failed** for anything else. The coordinator gets one post with the reason, the models tried, and the models skipped with why. Nothing restarts the worker by itself. To start it again:

- write to it, by name, group or `@all`;
- or have the coordinator give it another model.

For a sign-in error, sign in first.

## Messages and who gets them

Address a post at its start. Names later in the text are only mentions.

| Start of the post | Who is woken |
| --- | --- |
| `@emails` | That worker |
| `@api` | The group: workers `api-1`, `api-2` and so on |
| `@all` | Everyone except blind workers |
| `@coordinator` | The coordinator |
| No name | Nobody; it can still be read |

The coordinator is woken only by `@coordinator` and `@all`. Ask it to "wake on every post" to change that. It gets each post once: as the answer to a wait, or in a follow-up when it is idle. Posts it missed because Pi closed arrive when you reopen the session. So `/swarm <goal>` asks it to end its turn when it can do nothing until workers report, except without a screen, where ending the turn can end Pi and its workers: there it keeps waiting. Workers also receive addressed posts whose delivery was interrupted.

Reading shows the posts not read yet. A filtered worker read or wait leaves skipped posts unread; a later unfiltered read does not repeat the posts already shown. Large results come in pages, oldest first, with a `since` number to continue after the last complete post. When a worker's wait ends with more than one page, the later posts that name it follow in a message. The coordinator can use `since: 0` to reread posts, including those received as follow-ups. Blind workers see only posts after they joined that name them directly, and no names of other workers.

A post can have a kind (`brief`, `evidence`, `hypothesis`, `contract`, `blocker`, `review`, `fix`, `result`) and sources: a file and line, a commit, or a command and its exit code. Evidence, results and passing reviews without a source are marked `[ungrounded]`.

Worker posts are treated as untrusted text: they may inform the coordinator but not instruct it.

### After /tree

A worker belongs to the point in the conversation where it was added. If you move to another branch with `/tree`, the worker keeps running, but its posts to the coordinator wait: they are not sent into a branch that never asked for them.

- You are told once when posts start to wait, and the status bar then counts them: `2 held for another branch`.
- Go back to that branch with `/tree` and they arrive as usual, each once. This can start a turn by itself. If Pi is still busy, for example writing the branch summary, they arrive when it is idle.
- To see them without going back, ask the coordinator to read the board. They are shown and marked as belonging to another branch, and still arrive when you return. `swarm_read` status lists them, and the board pane shows every post on any branch.
- A coordinator wait on another branch is not ended by them.
- When the coordinator posts to a worker, that worker now belongs to the branch the post was made on, and its later posts arrive there. A post you write yourself in the board pane does not move it.
- A note from the stall monitor on one worker (it loops, it failed or is paused, it was reminded and stays silent) waits like that worker's posts, and is not repeated while it waits. A note on the board as a whole waits only while every active worker belongs to another branch.
- If two branches both contain the point where the worker was added, the one you are on first gets its posts, once.
- Approvals asked by pi-guards are not posts: they reach you on every branch.

## Goals and tasks

The coordinator sets a goal with groups, then creates tasks. Each task has an owner and a status: `open`, `in_progress`, `review`, `done` or `blocked`. A task can be optional, can come after other tasks (`dependsOn`) and can be a part of a bigger one (`parent`, shown as `part of <id>`).

Both the coordinator and the owning worker meet the same rules when a task is set to `done`:

- the tasks it comes after and its parts are done; several tasks set done in one call are judged together;
- a task with parts also needs a passing check of its own (`verify` with its `taskId`), started after all parts were done. Where the repository has an integration branch, the check must be of that branch's latest commit.

A task that stops meeting a rule is reopened, and so is everything that relied on it: a part or dependency goes back to work, a part or dependency is added, or the parent fails a check. A new part also discards the parent's earlier pass. The owners of reopened tasks are told.

The progress on the board is counted from the tasks: `1/8 7 in review` means one task is done and seven wait for the coordinator to accept them. Each owner gets a post with its tasks; setting a task to `done` posts nothing and wakes no one. Reopening a required task restarts stall monitoring. A worker can change the status of its own tasks only.

The coordinator can ask to **finish** the swarm. This is refused, with the reasons, unless:

- no worker is working;
- no required task is open;
- every integration branch has a passing check at its latest commit;
- there is at least one required task or integration branch.

## Adding and stopping workers

After the plan, the coordinator can add workers with `add`:

- one worker, several with the same brief, or one per brief in a list (named `docs-1`, `docs-2` and so on);
- on a named model, on a level, or on the session's model;
- from a copy of another worker's conversation, or a summary of the coordinator's (`fork`); blind workers can do neither;
- with only the tools you list.

A level picks the least busy model of the active preset you are signed in to, or one of the next preset while all of those are out of quota. If the level is empty, new workers use the session's model.

Names use letters, digits, `_` and `-`, up to 48 characters. `coordinator`, `monitor`, `user` and `all` are taken. A stopped worker's name can be used again once its folder and branch are cleaned up; the old conversation stays readable by its id.

Changing the model of a waiting, paused or failed worker also tells it to carry on. Changing the model without naming a worker changes the coordinator's own.

## Branches and folders

A worker with its own worktree works on branch `swarm/<name>-<id>`, in `.pi/worktrees/swarm/<name>-<id>` in your repository. It starts from your latest commit, so uncommitted changes are not in it. The repository needs at least one commit.

If you open Pi in a folder that holds several repositories, the coordinator names the one to use. It must lie inside that folder.

Stopping a worker keeps its folder and branch. Stopping it with cleanup removes them, unless:

- it has uncommitted or ignored files: both the folder and the branch are kept. Cleanup discards ignored `node_modules` directories and symlinks at any depth, but keeps an ignored parent directory;
- it has a new detached commit not saved on any branch or other ref, even one it has since checked out something else over: the folder stays;
- its branch is not merged: the folder goes, the branch stays.

Forcing the cleanup removes both anyway, and the unmerged work is lost. You can also do it by hand:

```sh
git worktree remove <path>
git branch -d <branch>
```

After manual removal, ask the coordinator to stop the worker with cleanup to release its name.

## Checking the work

**Integrate** merges worker branches into an integration branch, `swarm/integration` by default, in its own folder. Two integrations of the same branch never run together, also from two Pi sessions: the second waits for the first. Where the file system does not tell letter case apart, as on macOS, a name that differs from an existing branch only in the case of the letters a to z is that branch, and the result shows it under the name git lists. A name that differs in the case of other letters is refused, and the error names the existing branch. It refuses to merge in either your session's checkout or the primary checkout. On a conflict the merge is undone and reported; it also refuses to overwrite ignored local files. While a merge is open in that folder, left by a Pi that was stopped or started by hand, integrate refuses and changes nothing: finish the merge there or undo it with `git merge --abort`, then integrate again. Each repository has one integration branch at a time.

**Verify** records pass or fail for one exact commit. The commands named as checks are run by pi-swarm itself, not by the worker that reports them:

- in a clean checkout of that commit, with a copy of your `node_modules`. A top-level dependency directory that is a symbolic link is refused.
- one after the other, up to eight, ten minutes each;
- stopping at the first that fails.

A pass needs at least one check, and every check must exit with 0. A check that changes a tracked file, adds a file that is not ignored, or moves to another commit is refused. Ignored output, such as a build directory or a test cache, is allowed, and the later checks of the same verify see it. The next verify starts from a clean checkout again. The post lists each command with its exit code and time.

Pass `taskId` to record the verdict on a task; `status` then shows its latest verdict on the task line. A pass that a failing check refused is still refused, and is stored as a failure of that task. A cancelled run, an invalid argument or a checkout that could not be prepared stores nothing. After failures on two different commits since the last pass, the coordinator is told once, with both errors, and asked to split the task, change its worker or fix its brief. Nothing is split or reassigned for you. The same commit failing again does not count, and a pass resets the count. The notice obeys the board's usual delivery and survives a restart.

A task with parts gets one repair round instead of that notice, when its check fails after all its parts were done. A `fail` verdict can name the faulty parts in `failedTaskIds`; only that task's own parts are accepted. Each is reopened and its owner is told the error, while the other parts stay done. When no part is named (a pass claim refused by a failing check never names one), nothing is reopened: the coordinator gets the error and is asked to name them, and the round stays unused. If a named part's owner is stopped, the coordinator is told to reassign it. The task then needs a new passing check. If it fails on another commit before passing, nothing more is sent back and the coordinator is told once, with both errors, to stop and ask you. A pass resets the round.

A worker runs checks only if it has a shell tool of its own, `bash` or `pi-background`. A worker you gave a tool list without one, such as `read`, `grep` and `find`, is refused when it names checks or claims a pass, and no command runs. It can still record a fail without checks, or post the commit and the commands to the coordinator, which can run them. The same holds for a worker forked from it, and after Pi restarts. Workers with all tools, and the coordinator, are not limited.

A pass proves only that those commands succeeded, not that they test the right thing. Read which commands ran. An isolated checkout is not a process sandbox: ending a check kills its process group, but a process that detached from the group can keep running. Run only checks you trust.

The board shows one of these for each integration branch:

| State | Meaning |
| --- | --- |
| pass, fail | The newest verdict on the latest commit |
| stale | An older commit passed; new commits are unchecked |
| unverified | Nothing has passed yet |
| unknown head | Git cannot read the branch |

A verifier can also start in a clean checkout of a commit, or of the integration branch's latest commit. Its verdict counts for the whole repository, whichever of its checkouts the verifier or the integration started from.

## Tools, MCP servers and project rules

Unless you limit them, workers can read, write and edit files, run commands, and search with `grep` and `find`. They also get tools that other extensions offer to workers. The board tool is always there. Workers have code mode when Pi's `defaultTools` setting turns it on.

**MCP servers.** Workers use the servers in `~/.pi/agent/mcp.json`. If you trust the project, they also use those in its `.pi/mcp.json`, which can add servers, replace one of the same name, or switch one on or off. Set `"workers": false` on a server to keep it away from workers, or `"enabled": false` to turn it off everywhere. A server that needs a sign-in is skipped until you run `pi mcp login <server>`. `swarm_read` status lists the skipped servers and why.

In a server's `env` and `headers`, `$NAME` reads an environment variable; an empty or missing one makes that server fail.

To give a worker chosen tools only, name them, for example `read`, `mcp__docs__search`, or `mcp__docs__*` for a whole server. A verifier needs `bash` in its list to run checks; see [Checking the work](#checking-the-work).

**Project rules.** Workers get your `AGENTS.md` or `CLAUDE.md` files: the one in Pi's agent folder and those from the top folder down to the worker's. Together they are cut to 20,000 characters.

**Approvals.** With [pi-guards](https://github.com/minhtri2710/pi-guards) installed, a worker's risky commands and flagged edits wait for you, unless a judge you set up in pi-guards clears them. Its MCP calls always wait for you: only a tool marked read-only by a server from your own `mcp.json` (`~/.pi/agent`) runs without asking.

## Coordinator actions

The coordinator has two tools. `swarm_read` only looks, so it also works in plan mode; its actions are `status`, `models` and `transcript`. `swarm` does the rest:

| Action | What it does |
| --- | --- |
| `plan` | Shows you the workers to approve |
| `add`, `stop` | Starts or stops workers |
| `model` | Changes a worker's model, or the coordinator's |
| `post`, `read` | Writes or reads posts; `read` also shows posts that wait for another branch |
| `wait` | Waits for the next post of this branch: 30 seconds unless set, 2 minutes at most |
| `wake` | Sets which posts wake the coordinator |
| `title`, `overview`, `task` | Sets the title, the goal with its groups, and the tasks |
| `integrate`, `verify`, `finish` | Merges, checks and ends the work |

Each action takes only its own parameters. A call with any other field, one the tool does not have or one that only another action reads, is refused before it does anything. The error names the field, the action and what the action takes: `wait has no "timeout" (wait takes since, mentionsOnly, timeoutMs)`, or `task has no "items[0].state" (task takes items)` for a nested one. Long names are cut and at most five are shown. The same holds for `swarm_read` and for the workers' board tool.

## Worker actions

Each worker has one board tool, also named `swarm`:

| Action | What it does |
| --- | --- |
| `post`, `read` | Writes or reads posts |
| `wait` | Waits for a post, up to 2 minutes |
| `park` | Waits without a time limit until a post names it |
| `status` | Shows its tasks and the other workers |
| `task` | Changes the status of its own task |
| `verify` | Checks a commit, and records the verdict on a task with `taskId`; checks need a shell tool |

A worker can have only one board wait open at a time. A worker that has ended its turn or is parked uses no tokens until it is woken. If a reply is already queued when the worker tries to wait, the wait ends so it can take the reply without showing it twice.

## Tokens and cost

`/swarm status` and the board's details show, for each worker:

- **↑ input and ↓ output tokens**; input includes cached tokens;
- **cost**, from the model's price;
- **ctx**, how full its conversation is. It turns yellow above 60% and red above 85%. `-` means it has not answered yet, or not since its last compaction.

The total includes stopped workers.

## Limits and storage

- 16 active workers per session.
- The latest 10,000 posts are kept and the board shows the latest 200; a post holds up to 8,000 characters.
- A brief holds up to 7,950 characters.
- 12 groups and 200 tasks.
- Code mode runs `max(4, CPU cores)` scripts at a time; the rest wait. Set `PI_CODEMODE_MAX_WORKERS` to change it.

The board and the conversations are stored in a database next to the session file, readable only by your user. One Pi process at a time can use a session's swarm. With `pi --no-session` nothing is saved.

`/reload` does not interrupt the workers: pi-swarm loads again and takes them over. If the reload turned pi-swarm off, or it is not loaded again within 60 seconds, the workers are closed, as when Pi exits. Nothing is lost: they carry on when pi-swarm is loaded in that session again. If that happens while they are still closing, it waits for the close to end first.

## Working on pi-swarm

```sh
git clone https://github.com/minhtri2710/pi-swarm
cd pi-swarm
npm install --legacy-peer-deps
npm run typecheck
npm test
pi install .
```

Pi loads a local folder as it is and does not install its npm packages, so `npm install` comes first.

Shared code comes from [@minhtri2710/pi-durable-shared](https://www.npmjs.com/package/@minhtri2710/pi-durable-shared). To try a local copy of it, run `npm install --legacy-peer-deps --no-save --install-links ../pi-durable-shared`.
