# Working with a local model

Fieldbook's agent is answered by the model on your own Outcrop server, not by a cloud model. That model is good at
everyday coding work, and it is private. It is also slower, and it reads every word you send it before it answers.
This page is about getting good results from it, and about what to expect from its speed. The
[user guide](guide.md) covers how the panel works.

The advice here comes from an evaluation run before Fieldbook was built: real coding tasks, each checked
mechanically (tests pass, hidden tests pass, nothing else changed), on a server with one graphics card and on a much
faster one. Every run passed, but the tasks were small, and each ran once or a few times: a good sign, not a
promise.

## What it is good at

The model handles well:

- **Small changes with a clear target:** change a setting and update the README to match; rename a function across
  several files; add a function with its tests.
- **Fixing code behind a failing test,** and bugs described in a sentence or two, with a test for each fix.
- **Small features across a few files,** with a test and the docs.
- **Questions about the code:** "where is the retry delay set?", "what calls `parse()`?".
- **Working from a short specification,** where the edge cases are written down.

It uses its tools reliably. A small task usually takes between 4 and 14 steps, and it often reads several files in one
step. When a tool call goes wrong (an edit whose text does not match, say), it puts it right on the next step.

Where it is weaker, or slower:

- **Reading a large codebase to answer one question** works, but takes many steps and minutes, not seconds. Point it
  at the right files if you know them.
- **Long chains of reasoning.** The tasks above did not need them. For a problem that does, turn thinking on (below).
- **Big, vague requests.** "Clean up this project" gives the model too much to read and too little to aim at.

It is not a frontier cloud model. Fieldbook sits beside Claude Code, not in its place: use it when the task does not
need the biggest model, when your cloud allowance has run out, or when the project should not leave your network.

## How to ask

- **One concrete step at a time.** "Add a `--json` flag to `status` that prints the same fields" works better than
  "improve the CLI". Several small turns beat one large one.
- **Name the files.** "The bug is in `src/net/retry.ts`" saves the model a search. Better still, attach the file or
  select the lines: the chip says what they cost.
- **Say how to check.** "Run `npm test -- net.test.ts` until it passes." The model runs tests well, and a test that
  passes is the best sign the work is done. Let it run them; they run in the sandbox.
- **Describe the bug, not the fix,** when you do not know the cause: what you did, what you expected, what happened.
- **Use Plan mode for something larger.** The agent explores, writes a plan, and changes nothing until you approve it.
  Then choose "Do it in a new session" (see [below](#what-makes-it-read-again)).
- **Use a chat for a question about code you can select.** A chat has no tools and a much smaller prompt, so it
  answers sooner.
- **Expect it to ask for the network.** With "Ask per site", the first time a command needs a site (an `npm install`,
  say), you are asked once for that site. With "Off", the model asks to run the command outside the sandbox, with a
  reason, usually on its first try. A `git commit` asks to leave the sandbox too, because the project's `.git` is
  read-only to commands.

## What to expect from speed

The server reads your prompt before it writes anything, and reading is often the slow part. On a modest server with
one graphics card it reads a few hundred tokens a second; faster cards read thousands. (A token is roughly three or
four characters of code.) An empty session in the panel shows your server's own figure, for example "Your server
reads about 200 tokens a second." The figures below use 200 as an example; work them out with yours.

- **The first answer is the slow one.** A new session's prompt is about 3,700 tokens with the usual tools. Goals,
  subagents and workflows add 550 to 2,700 tokens, web search adds its two tools, and a large `AGENTS.md` adds its own
  size. The very first time, the
  server reads all of it. After that, a new session reuses the beginning the last one left in the server's memory and
  reads only a few hundred new tokens, so it starts in seconds. That needs the server to still hold that beginning, and
  the new session to have the same tools and the same thinking setting.
- **Follow-up steps are fast,** because the server keeps the conversation so far and reads only what is new: usually a
  few hundred tokens a step.
- **Context costs time.** Every file, selection or picture you attach is read once, at the server's speed. The chip
  says how long: "retry.ts · about 1,900 tokens · 10 s to read". Attach what matters, not everything that might.
- **Waiting in line.** Many servers answer one request at a time. If someone else is using it, the status line says
  "Waiting: the server is answering another request (1 ahead of you)". A request waits its turn, for up to two
  hours.
- **A preset switch** in the Outcrop console takes about a minute. Requests wait for it, then go on.

The status line always says which of these is happening, with the time left where it can tell.

## What makes it read again

The server keeps a conversation ready only from its beginning. Anything that changes the beginning, or pushes the
conversation out of the server's memory, makes it read the whole conversation again. At 200 tokens a second, a
60,000-token conversation takes five minutes to read again. These are the usual causes:

- **Two sessions working at once.** Many one-card servers keep only one conversation ready. Two sessions
  taking turns make it read each one again at every step. The panel says when this happens. Finishing one first is
  faster.
- **Switching into or out of Plan mode,** and **switching thinking on or off** in a running session. The panel says
  what it costs before it switches. Choose both when the session starts instead.
- **"Do it here" after a plan.** Leaving plan mode changes the beginning of the conversation. "Do it in a new session"
  starts from the plan instead, and reads a few hundred tokens.
- **Coming back to an old session** after other work has filled the server's memory.
- **Subagents,** on a server that keeps one conversation ready: each switch between the agent and a subagent is a
  re-read. That is why `fieldbook.subagents` is `auto` by default, which means none on such a server.

## When to start a fresh session

- **When the task is done.** A new task in a new session starts with a small prompt and finishes faster.
- **When the panel suggests it.** Past 60,000 tokens the panel says "This session is long", with **Continue in a new
  session**: the agent writes a summary of where things stand, and a new session starts from it. This is usually
  better than **Compact now**, which takes several long requests (the server reads the whole conversation, writes a
  summary, then reads again what follows it) and can take several minutes.
- **When the session wandered.** If the agent is going in circles, a fresh session with a sharper request, naming the
  files, usually does better than more steering.

DeepSeek Harness also compacts a session by itself near the model's limit, at the cost of one long request.

## Thinking on or off

**Think before each step** (under the message box) makes the model reason before each step. It is off by default.

In the evaluation, no task failed either way. With thinking off, groups of tasks took 30 to 60% less time, because
thinking writes two to three times as many tokens. With thinking on, the model more often checked its own work beyond
the tests (a script to reproduce the bug, a comparison with the old code).

- **Leave it off** for everyday work: renames, small fixes, tests, questions.
- **Turn it on** for a problem that needs long reasoning: a subtle bug, a tricky specification.
- **Choose it when the session starts.** Changing it later makes the server read the whole conversation again, and
  sessions with thinking on and off do not share the beginning the server keeps ready. `fieldbook.thinking` sets it
  for new sessions.

## Goals

"Keep going until done" lets the agent work through several rounds by itself (at most 12). The model does not set
itself a goal unasked: in the evaluation it simply did the work. Tick it when you want the agent to carry on without
you, for example to get a test suite green, and keep an eye on the rounds above the message box.
