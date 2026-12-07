# herdr-workspace-sidebar

A workspace sidebar mod suite for **Herdr** (`herdr-app`) + **Omarchy**, featuring full file/folder management, workspace file search, and multi-repository Git change inspection without needing to `cd` into each repository first.

## Included

- `mods/vscode-sidebar`:
  - **Explorer**: Tree browser with icon toolbar (`New File`, `New Folder`, `Paste`, `Collapse`, `Refresh`), right-click floating context menu (`New File`, `New Folder`, `Open Preview`, `Copy`, `Cut`, `Paste`, `Rename`, `Copy Path`, `Delete`), syntax-highlighted preview, and inline `Edit` / `Save` mode.
  - **Search**: Fast workspace-wide file search (`rg --files` / `find`) with click-to-preview.
  - **Git (Multi-Repo)**: Automatically discovers all `.git` repositories under the active workspace root, provides a repo switcher dropdown with branch and change counts, and supports inline diff preview plus `Stage` / `Unstage` / `Discard`.
- `mods/vscode-tabs`:
  - Companion tab-strip mod (cloned from `omarchy-tabs`) that replaces the `Files` / `Changes` / `Graph` panel buttons with a single **Sidebar** toggle button.
- `layouts/omarchy-vscode.json`:
  - Personal layout cloned from `omarchy` wired to `vscode-sidebar` and `vscode-tabs`.

## Installation

Copy the mods and layout into `~/.config/herdr-app/`:

```sh
cp -r mods/vscode-sidebar ~/.config/herdr-app/mods/
cp -r mods/vscode-tabs ~/.config/herdr-app/mods/
cp layouts/omarchy-vscode.json ~/.config/herdr-app/layouts/
```

Validate and switch to the layout:

```sh
herdr-app check ~/.config/herdr-app/mods/vscode-sidebar
herdr-app check ~/.config/herdr-app/mods/vscode-tabs
herdr-app do layout.switch --name omarchy-vscode
```
