# pi-swarm

pi-swarm lets Pi work on one goal with a team of agents at the same time, while you watch and steer them from one screen.

![The swarm board: the goal and its progress at the top, a card for each agent, and the messages they send each other](docs/images/board.png)

## What you can do with it

- **Hand over a big goal.** Your Pi session becomes the *coordinator*: it splits the goal into parts and gives each part to a *worker*, an agent with its own conversation.
- **Approve the plan first.** You see who will do what, on which model, before any worker starts.
- **See what everyone is doing.** The board shows each worker's state, its messages and the progress of the goal.
- **Step in at any time.** Write to a worker, read its full conversation, or stop it.
- **Keep edits apart.** Workers that change files get their own branch and folder, so they do not overwrite each other.
- **Have the result checked.** The plan includes a separate worker that tests the others' work. A check of one task is shown on that task, and after two failed commits the coordinator is told to change course. A split task is done only when its parts are done and the whole has passed its own check; if the whole fails, the faulty parts go back to their workers once, and a second failure comes to you.

## Install

You need Pi 1.11 or newer, Node 22.18 or newer, and a model you are signed in to.

```sh
pi install https://github.com/minhtri2710/pi-swarm
```

Then turn on Pi's code mode, which the coordinator uses to reach the swarm. It is off by default. Add this to `~/.pi/agent/settings.json`, or add `"+codemode"` to the list if you already have one:

```json
{ "defaultTools": ["+codemode"] }
```

Restart Pi.

## Your first swarm

Open Pi in a git repository with at least one commit, and type:

```text
/swarm Add paging to the items API
```

Pi reads the project and shows you a plan:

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

Press `enter` to start, `e` to edit the selected worker's task first, or `escape` to cancel. Press `alt+s` to open the board.

The coordinator combines the workers' branches on a separate integration branch (`integrate`), checks its latest commit (`verify`), then asks the swarm to confirm the work is complete (`finish`). On success it reports only the result branch name, usually `swarm/integration`. You decide when to merge it into your branch.

## Commands and keys

| Type or press | What it does |
| --- | --- |
| `/swarm <goal>` | Plan a swarm for a goal |
| `/swarm` or `alt+s` | Open the board |
| `/swarm status` | List the workers with their tokens and cost |
| `alt+t` | See who is stuck, and why |
| `tab`, arrow keys | On the board: move between sections and items |
| `@` | On the board: write to the selected worker |
| `t` | On the board: read the selected worker's conversation |
| `x`, then `y` | On the board: stop the selected worker |

## Good to know

- **Workers act with your permissions.** They can run commands and change files without asking. Install [pi-guards](https://github.com/minhtri2710/pi-guards) to be asked before risky ones.
- **Every worker uses your model quota.** A session can have up to 16 workers. The plan's cost is an estimate, not a limit.
- **A worker can run out of quota.** List your models in [pi-utils](https://github.com/minhtri2710/pi-utils), and the worker moves to another one by itself. When none fits, it pauses and the coordinator is told which models it tried and skipped.
- **Work stops when Pi closes.** Open the same session again and the workers carry on.
- **Finished work leaves folders behind.** Worker branches and their folders, in `.pi/worktrees` of your repository, stay until you ask the coordinator to clean them up.

Everything else, from choosing models to checking merged work, is in the [reference](docs/reference.md).
