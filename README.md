# herdr-workspace-sidebar

A workspace sidebar mod suite for **Herdr** (`herdr-app`) + **Omarchy**, featuring full file/folder management, workspace file search, and multi-repository Git change inspection without needing to `cd` into each repository first.

## Included

- `mods/vscode-sidebar`:
  - **Explorer**: Tree browser with icon toolbar (`New File`, `New Folder`, `Paste`, `Collapse`, `Refresh`), right-click floating context menu (`New File`, `New Folder`, `Open Preview`, `Copy`, `Cut`, `Paste`, `Rename`, `Copy Path`, `Delete`), syntax-highlighted preview, and inline `Edit` / `Save` mode.
  - **Images**: Opening an image in Explorer shows it with its size. SVG can switch between the picture and its text.
  - **Audio and video**: Opening a media file in Explorer shows its poster or waveform, details, and play, seek and volume controls. Audio plays in the background until you leave the preview; video plays small in the preview itself, or in an `mpv` window for full quality. Needs `mpv` to play, and `ffmpeg` for pictures, details and video in the preview (without it, video opens in the window). Herdr keeps part of every picture it has shown in memory until it quits, so video in the preview moves on to the window after about 100 MB of that. Local files only.
  - **Search**: Fast workspace-wide file search (`rg --files` / `find`) with click-to-preview.
  - **Git (Multi-Repo)**: Automatically discovers all `.git` repositories under the active workspace root, with a repo switcher showing branch and change counts. Laid out like VS Code's Source Control: commit box, collapsible `Merge Changes` / `Staged Changes` / `Changes` groups, and per-file or per-group `Stage` / `Unstage` / `Discard` on hover.
  - **Diff tab**: Clicking a change opens it in the main area, reusing one tab per space. Side-by-side (inline when narrower than 900px, or by choice), syntax colors, word-level changes, foldable unchanged lines, and a change ruler. `Full file` shows the whole current file with its changed lines marked. Markdown files have a `Preview` of the rendered text before and after, with the changed parts highlighted. Images show before and after with their size; formats Herdr can't draw itself (AVIF, HEIC, JPEG XL, PSD, TGA, RAW, …) are converted with ImageMagick, `sips` or `ffmpeg` when installed. `F7` / `Shift+F7` go to the next / previous change, `Left` / `Right` or a horizontal scroll pans long lines.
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
