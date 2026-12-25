# Perforce

> Experimental, and off by default.

T3 Code can show the files you have open in a Perforce workspace, with their diffs, and what each turn of a thread changed.

## Turn it on

1. Start the T3 Code server with `T3CODE_FEATURE_FLAGS=perforce`.
2. In the workspace folder you use as a project, create `.t3code/vcs.json`:

   ```json
   { "vcs": { "kind": "perforce" } }
   ```

3. Sign in with `p4 login` on the machine that runs the server.

The server, user and workspace come from your usual Perforce settings: P4CONFIG files, environment variables and `p4 set`. T3 Code never asks for or stores your password.

## What you see

- **Opened files** in a thread's details shows the lines added and removed. Select it to open the Diff pane.
- If the sign-in expired, the server is not trusted, or the folder is outside the workspace, the same row says what to do.

**Opened files** lists only files open in Perforce. Binary files and files over 1 MB are listed without their content.

## Turn diffs

In the Diff pane, choose **Latest turn** or an earlier turn to see what changed between its start and end. This covers:

- files the agent opened and changed; a file that was only opened is not listed
- files changed or added without `p4 edit` or `p4 add`, unless P4IGNORE covers them
- files opened and submitted within the turn

T3 Code only reads from Perforce for this. It opens, reverts and submits nothing. The content is kept in T3 Code's own data folder, outside your workspace.

Some changes can be missing from a turn:

- a synced file deleted without `p4 delete`
- files changed without `p4 edit`, when more than 1,000 are found or the search takes too long. Add build output to P4IGNORE to avoid this.
- in an `allwrite` workspace, changes without `p4 edit` from before the thread's first turn count as that turn's if it changes the same file again

Threads in one project share its files, so a turn's diff includes what you or another thread changed meanwhile.

## Not available yet

- Rewinding files to an earlier turn. T3 Code only does that in a thread's own worktree, so **Edit from here** rewinds the conversation and keeps your files.
- Shelving, submitting, syncing and switching streams from T3 Code
- Perforce Swarm reviews
- A separate workspace for each thread: threads in one project share its files
- The mobile apps, which show a Perforce project as a plain folder
