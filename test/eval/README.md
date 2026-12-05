# The evaluation

Real coding tasks, each with a mechanical check, run through the pinned dsh against a real Outcrop server (PLAN §7,
"Tasks"): pass or fail, steps, tokens read and reused, time. Run it before each release, and whenever the dsh pin or a
preset changes, on each server Fieldbook is tuned for; compare with the runs before (Phase 0's are the baseline). It
never runs in CI: it needs a real server, and a model that does the work.

```sh
node test/eval/run.ts --server http://YOUR-SERVER.local:8080 --token-file ~/outcrop-token \
  --dsh-root ~/fieldbook-dsh --label YOUR-SERVER
```

- `--server` and `--token-file`: the server and a file with a token for it, as setup takes them. The token is read
  and passed on, never printed or written to the results. `--ca-file` names the server's certificate authority, for an
  `https://` server with its own.
- `--dsh-root` (or `FIELDBOOK_DSH_ROOT`): the pinned dsh, installed as setup installs it:
  `cp pin/package.json pin/package-lock.json DIR/ && (cd DIR && npm ci --ignore-scripts)`.
- `TMPDIR` must be a folder outside `/tmp`: each task's Fieldbook home and project go there, and Fieldbook opens no
  session in `/tmp`.
- `--tasks config,rename,…` or `all`; `--list` lists them. Without it, every task but the four that read Outcrop's own
  code (`explore`, `delegate`, `forktask`, `trace`), which need `--codebase DIR`: `console/outcrop` of an Outcrop
  checkout. Their checks know that code's answers (a 120-second hold, `allows_scope`, …), so use the commit CI pins
  (`OUTCROP_REF` in `.github/workflows/ci.yml`) or say which in `--label`; the run records the commit.
- `--thinking on|off` chooses thinking for every session (without it, as Fieldbook's preset leaves it);
  `--approve rejected` refuses every request to approve (allowed once by default); `--timeout SECONDS` per task
  (1500); `--keep` keeps each task's home and project to look at.

**The checks run what the model wrote, on this computer, outside any sandbox.** They run the project's tests and
CLI with Node (`node --test`, `node src/cli.js`), and the model wrote that code: a model that misbehaves, or a server
that answers as one, gets to run code as you. Run the evaluation only on a computer, or in a throwaway account or
virtual machine, that you are fine with that code reaching, and never with this checkout's credentials or anything
else of value in reach. The runner's own `--self-check` runs only the reference solutions.

Each task gets a throwaway Fieldbook home set up as setup sets one up (with Fieldbook's sandbox script where bwrap
can make its sandbox here), its own agent, a new session in a project the task builds, and one prompt. Nobody answers
questions or the proxy's network questions: the run declines them. Once nothing runs any more (no turn, nothing
queued or waiting, no subagent, nothing new for 4 seconds) the task's check judges the project and the answer: every
text the model wrote in the session, not only its last message, since a subagent's "finished" notice can arrive after
the answer and draw a last step, or turn, that says only that nothing more is needed. A
small proxy between dsh and the server, which config.json names as the server, reads the server's own counts of each
request.

## Results

Into `--out`: by default `internal_docs/eval/<time>/` of this repository, which git ignores; the runner refuses any
other folder inside the repository, links followed (`results-folder.ts`). Results are kept there, never committed:
they name the servers.

- `run.json`: the run (Fieldbook's commit, dsh's version, the sandbox, the options, the codebase's commit);
- `summary.json`: every task's result, written after each task;
- `<task>/result.json`: pass or fail and why, the outcome (`done`, `timeout`, `error`), time, turns, steps, tool
  calls and errors, approvals, subagents, and the requests with the server's counts (tokens read, reused, written,
  reading and writing time);
- `<task>/events.jsonl`: the session's events.

One line per task is printed as it ends; the exit code is 0 when every task passed.

## The tasks and their checks

`tasks.ts`. Phase 0's tasks (`internal_docs/SPIKE.md` §8), with the checks it found weak made strict:

- every task names the files it may change, and a change to any other fails it;
- the answers about Outcrop's code must name the functions, and a task that asks for a subagent must have started
  one;
- where the model writes tests, they are run against the reference code (where they must pass) and against
  deliberately wrong versions of it (where they should fail). The diagnosis must catch each of its two faults; for
  the others, how many wrong versions the model's tests catch is reported in `mutants`. Tests that fail on the
  reference code test something of the model's own, and are not scored.

The network task of Phase 0 (fetching a server's status with curl) is not kept: it named a server, and commands now
reach the network through the per-site proxy, which asks the person.

`node test/eval/run.ts --self-check` needs no server: each check must fail the untouched project and pass a reference
solution, whose own tests must catch every wrong version. `npm test` runs it (`tasks.test.ts`), so a change to a
task's project or check is tested like any other. With `--codebase DIR` it checks the four codebase tasks too.

Against Outcrop's dev stack (its fake engine answers with placeholder words and calls no tool unless the prompt
scripts one), every task runs to its end and fails its check: that shows the runner, not the model.
