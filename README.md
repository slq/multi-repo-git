# Multi-Repo Git

IntelliJ-style Git for a VS Code workspace that holds many repositories.

Open the **Git Projects** icon in the activity bar.

## What it does

- **One changes list.** Every changed file of every repository in one tree: *Changes* and *Unversioned Files*, then repository, then folders. Switch between tree and flat list in the view's toolbar. Click a file to see its diff against `HEAD`.
- **One commit.** Tick the files to commit, type a message, press **Commit** (`Ctrl+Enter`) or **Commit and Push** (`Ctrl+Shift+Enter`). Each repository with ticked files gets a commit with that message. Changes in the active changelist are ticked by default, unversioned files are not. The staging area is not part of the workflow: exactly the ticked files are committed.
- **Changelists.** Named groups of changes across all repositories, as in IntelliJ. One list is active (highlighted, shown first): a file that starts to change joins it and stays in its list until it is committed, rolled back or moved. Create a list with the `+` button; set active, rename or delete from the list's context menu. Move files with *Move to Another Changelist…* or by dragging them onto a list. Moving an unversioned file to a list puts it under version control (`git add --intent-to-add`). By default only the changes of the active list are ticked for commit. Deleting a list moves its files to the active one. Lists are stored per workspace.
- **One file in several changelists.** A modified text file is tracked by blocks of changed lines. A new block joins the active list; a block you keep editing stays in its list. So a file changed under *List-A* and changed again elsewhere under *List-B* appears in both, each row saying how many of the file's changes it holds. Clicking a row shows only that list's changes; committing a list commits only its lines. To move single blocks, put the cursor (or a selection) on them in the editor and run *Move Changed Lines to Another Changelist…* from the context menu. Added, deleted, renamed and binary files always belong to one list as a whole.
- **Update Project (`Ctrl+T`).** Pulls every repository at once, several in parallel. Local changes are stashed and restored automatically. A summary says what was updated, what was skipped (detached HEAD, no tracked branch) and what failed; the incoming commits are listed in the *Git Projects* output channel.
- **Push.** Lists the repositories with unpushed commits; choose which to push.
- **Branches.** *Checkout Branch in All Repositories* switches every repository that has the branch and leaves the rest alone. *New Branch in Repositories* creates a branch in the repositories you pick.
- **Rollback.** Right-click files, folders or a repository. Unversioned files go to the trash.
- **Repositories view.** Every repository with its branch, ahead/behind counts and number of changes; update, fetch, push, checkout or open a terminal per repository.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `multirepoGit.scanDepth` | `4` | Folder levels searched for repositories |
| `multirepoGit.ignoredFolders` | `node_modules`, `build`, `target`, `dist`, `out` | Folders never searched or watched |
| `multirepoGit.updateMethod` | `merge` | `merge`, `rebase` or `branchDefault` (plain `git pull`) |
| `multirepoGit.concurrency` | `6` | Repositories updated, fetched or pushed at once |
| `multirepoGit.networkTimeoutSeconds` | `300` | Limit for one pull, fetch or push |

`Ctrl+T` replaces VS Code's *Go to Symbol in Workspace* shortcut. Change either one in *Keyboard Shortcuts*.

To quiet the built-in Source Control view in such a workspace, set `"git.autoRepositoryDetection": false`.

## Development

```
npm install
npm run test:git     # Git layer against throw-away repositories
npm run test:smoke   # the extension in a real VS Code with a throw-away profile
npm run package      # builds multirepo-git-<version>.vsix
code --install-extension multirepo-git-0.3.0.vsix
```

Requires Git 2.27 or newer.
