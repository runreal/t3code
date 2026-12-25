# Perforce

> Experimental, and off by default.

T3 Code can show the files you have open in a Perforce workspace, with their diffs, what each turn of a thread changed, your pending changelists, and Swarm reviews.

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

T3 Code only reads from Perforce for this. The content is kept in T3 Code's own data folder, outside your workspace.

Some changes can be missing from a turn:

- a synced file deleted without `p4 delete`
- files changed without `p4 edit`, when more than 1,000 are found or the search takes too long. Add build output to P4IGNORE to avoid this.
- in an `allwrite` workspace, changes without `p4 edit` from before the thread's first turn count as that turn's if it changes the same file again

Threads in one project share its files, so a turn's diff includes what you or another thread changed meanwhile.

## The Perforce panel

In a thread of a Perforce project, open **Perforce** from the right panel's **+** menu, or select **Changelists** in the thread's details. The panel stays open beside the chat and has two views: **Changelists** and **Reviews**.

## Changelists

**Changelists** lists your pending changelists. From there you can:

- open the files that were changed without `p4 edit`, with **Find changed files**
- make changelists, edit their descriptions and move files between them
- shelve, unshelve, revert and submit
- resolve files that somebody else changed too
- get the latest revisions, or switch to another stream

Select files to act on only those. Anything that changes the server, or files on disk, first shows what it will do. If a file changes after that, T3 Code asks you to look again.

While an agent works in the workspace, T3 Code does not submit, revert, resolve, unshelve, sync or switch streams for you. This counts an agent in any folder of the workspace. Stop the agent or wait for it first. Switching streams also needs a workspace without open files.

Agents can do the same. They read changelists and diffs and open files on their own, and can preview the rest. Only a thread with **Full access** can shelve, revert, submit or sync without you.

### Resolve conflicts

When **Get latest** or unshelving brings a newer version of a file you have open, the file is marked **Needs resolving**.

1. Choose **Merge**. Files that changed in different places are combined. Files where both sides changed the same lines stay as they are.
2. For what is left, open **Choose a version**:
   - **Keep mine** ignores the newer version. Submitting then undoes it.
   - **Take theirs** drops your changes.
   - **Add conflict markers** writes both versions into the file. Edit it yourself, or ask the agent to. Text files only.

A changelist with conflict markers in it cannot be submitted.

## Swarm reviews

If your Perforce server names a Swarm server, **Reviews** in the Perforce panel lists its reviews. Show all of them, your own, or those that need your vote. You can:

- read a review's description, comments, votes, test status and diff, and the diff of each earlier version
- comment on the review or on a line, reply, and mark tasks as addressed
- vote up or down on reviews that are not your own. Your comment and any line comments are sent with the vote
- add reviewers, and archive or reopen a review
- link a review to the thread, which then shows its state
- send a comment to the agent, with **Fix** or **Add to chat**

Agents can do the same with T3 Code's pull request tools. In a thread with **Full access** they can also request a review.

### Request a review

1. Select **Request review** on a changelist. The default changelist asks for a description first, and its files move to a new changelist.
2. Check the files, then select **Request review** again. T3 Code shelves them, requests the review, links it to the thread and opens it.
3. Add reviewers with the button beside **Reviewers**.

If the changelist has a review already, the same button adds a version to it.

A changelist cannot be submitted while it has a shelf. Delete the shelf first, with **…** on the changelist.

### Set up Swarm

1. An administrator sets the `P4.Swarm.URL` property on the Perforce server, as for P4V. The address must use HTTPS.
2. On the machine that runs T3 Code, sign in with `p4 login -a`. Swarm runs on another machine, so it needs a ticket that works on every host.

T3 Code reads the ticket that `p4 login` saved and sends it only to that Swarm server. If only a P4CONFIG file in the project names the Perforce server, T3 Code looks for a ticket stored under exactly that address, since such a file can come from anyone. It uses no ticket at all when that file turns off encryption for your own server or brings its own `P4TRUST` file, and it refuses a P4CONFIG file whose `P4PORT` starts with `rsh:`, which would run a command. If Swarm then asks you to sign in although you did, name the server yourself with `p4 set P4PORT=<address>`. If Swarm uses a private certificate authority, set `NODE_EXTRA_CA_CERTS` to its certificate before you start the server.

Good to know:

- The list holds every review you can see on that Swarm server, not only those of the project's stream.
- Reviews are not on the **Pull requests** page.
- A vote does not change the state. Moving a review to the state **Approved**, and submitting it, is done in Swarm.
- An approved review stays open until its files are submitted.
- To work on a review's files, unshelve them. **Fix** tells the agent to do that in your workspace.
- Swarm 2026.4 is required.

## Not available yet

- Rewinding files to an earlier turn. T3 Code only does that in a thread's own worktree, so **Edit from here** rewinds the conversation and keeps your files.
- Comparing both sides of a conflict next to each other: use P4V for that
- A separate workspace for each thread: threads in one project share its files
- The mobile apps, which show a Perforce project as a plain folder
