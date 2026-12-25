# Perforce

> Experimental, and off by default.

T3 Code can show the files you have open in a Perforce workspace, with their diffs, beside a thread.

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

Only files open in Perforce are listed. A file that an agent changed without `p4 edit` is not, so ask your agents to open files first. Binary files and files over 1 MB are listed without their content.

## Not available yet

- Turn diffs and rewinding files to an earlier turn
- Shelving, submitting, syncing and switching streams from T3 Code
- Perforce Swarm reviews
- A separate workspace for each thread: threads in one project share its files
- The mobile apps, which show a Perforce project as a plain folder
