# Rationale: continuing a chat (rule 15)

## Change
- `tasks:run` accepts an optional `taskId` (`TaskRunRequest`, still `.strict()`, bounded). With it, the prompt is a follow-up in that chat instead of a new task.
- New recorder event type `user.message` (payload `{prompt}`) records follow-ups; the first message stays in `task.created`.
- `createTaskRunner.start` loads the task, checks it belongs to the open folder, records the follow-up and passes the earlier prompts and replies (from Flight Recorder events, capped at 12,000 chars, newest kept) to `runtime.run` as a seed for the model history.
- Renderer: the composer sends `taskId` when a chat is open; New Chat clears it. The chat shows every turn.

## Why
Every message used to create a new chat, so nothing had memory of the earlier conversation.

## Security impact
None new. Still one run at a time (`BUSY`), still read-only runs, file changes still need approval, and `taskId` is only an id the main process resolves; unknown ids give `NOT_FOUND`. Earlier model output is replayed as untrusted context, like any model text.

## Not done
Claude's own CLI session (`--resume`) is not carried across runs; memory comes from the replayed history, which works for every provider. Dependencies: none added.
