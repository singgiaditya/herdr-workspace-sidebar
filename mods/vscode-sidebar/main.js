// VS Code-inspired sidebar for Herdr: Explorer (full file CRUD), Search, and Multi-Repo Git Changes.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, Input, InputState, TextView } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, watchFolder, theme, settings, window, checking, openOverlay, closeOverlay, props, shared, setShared, run } from "herdr";
import { fileAppearance, folderAppearance, gitStatus, statusColor } from "./appearance.js";
import { listDirectory, searchFiles, createFile, createFolder, renamePath, copyPath, movePath, deletePath, saveFileContent, copyTextToClipboard, joinFsPath, normPath } from "./fs.js";
import { discoverRepos, loadRepoStatus, gitStage, gitUnstage, gitDiscard, gitCommit } from "./git.js";
import { DiffView, gitChanged, diffTab, diffTabName, gitRevision, setDiffTarget } from "./diff-view.js";
import { renderScm } from "./scm.js";
import { MediaPreview, mediaKind } from "./media.js";
import { fitImage, isImage, isTextImage, loadImageFile, redrawForImage } from "./images.js";

const PER_FOLDER = 500;
const TOTAL = 5000;
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html" };

// Where each space was before a mod pane (our diff tab, say) took the focus: those have no folder of their own.
const lastLocation = new Map();

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  if (pane?.mod && lastLocation.has(space?.id)) return lastLocation.get(space.id);
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  const here = { cwd: pane?.cwd || f?.cwd || space?.folder, on };
  if (space && !pane?.mod) lastLocation.set(space.id, here);
  return here;
}

const contextKey = () => JSON.stringify(location());

function parentOf(relPath) {
  if (!relPath || !relPath.includes("/")) return "";
  return relPath.slice(0, relPath.lastIndexOf("/"));
}

function baseOf(relPath) {
  if (!relPath) return "";
  return relPath.includes("/") ? relPath.slice(relPath.lastIndexOf("/") + 1) : relPath;
}

function isMarkdown(path) {
  if (!path || !path.includes(".")) return false;
  const ext = path.split(".").pop().toLowerCase();
  return ext === "md" || ext === "mdx" || ext === "markdown";
}

function chip(id, label, active, t, onClick) {
  return div().id(id).px(8).py(3).rounded(4).cursor_pointer().text_size(11)
    .when(active, el => el.bg(t.accent + "28"))
    .text_color(active ? t.accent : t.muted)
    .hover(s => s.bg(t.foreground + "14").text_color(t.foreground))
    .on_click((_e, cx) => onClick(cx))
    .child(label);
}

function actionBtn(id, label, t, onClick, danger = false) {
  return div().id(id).px(7).py(3).rounded(4).cursor_pointer().text_size(11)
    .bg(danger ? t.ansi1 + "22" : t.foreground + "12")
    .text_color(danger ? t.ansi1 : t.foreground)
    .hover(s => s.bg(danger ? t.ansi1 + "38" : t.foreground + "22"))
    .on_click((_e, cx) => onClick(cx))
    .child(label);
}

function iconBtn(id, iconPath, t, onClick) {
  return div().id(id).w(24).h(24).flex().items_center().justify_center().rounded(4).cursor_pointer()
    .text_color(t.muted).hover(s => s.bg(t.foreground + "18").text_color(t.foreground))
    .on_click((_e, cx) => onClick(cx))
    .child(svg(iconPath).size(14));
}

function menuItemsFor(item, hasClipboard) {
  const items = item.dir
    ? [
        { action: "new-file", label: "New File" },
        { action: "new-folder", label: "New Folder" },
        { sep: true },
        { action: "copy", label: "Copy" },
        { action: "cut", label: "Cut" },
      ]
    : [
        { action: "open", label: "Open Preview" },
        { sep: true },
        { action: "copy", label: "Copy" },
        { action: "cut", label: "Cut" },
      ];
  if (hasClipboard) items.push({ action: "paste", label: item.dir ? "Paste Into Folder" : "Paste" });
  items.push(
    { sep: true },
    { action: "rename", label: "Rename" },
    { action: "copy-path", label: "Copy Path" },
    { action: "delete", label: "Delete", danger: true }
  );
  return items;
}

function menuHeight(items) {
  return items.reduce((h, it) => h + (it.sep ? 9 : 28), 12);
}

export default class VscodeSidebar extends View {
  init(_props, cx) {
    const p = props();
    if (p?.role === "context-menu") {
      this.isPopup = true;
      return;
    }
    if (p?.role === "diff") {
      this.diff = new DiffView(p.space, cx);
      return;
    }
    this.handle = cx.focus_handle();
    this.tab = "explorer"; // "explorer" | "search" | "git"
    this.entries = new Map();
    this.folders = new Set();
    this.pending = new Set();
    this.marks = {};
    this.selected = null; // { path, dir }
    this.selectedPaths = new Set(); // Set<string>
    this.anchorPath = null; // string for Shift+Click range
    this.visibleItems = []; // [{ path, name, dir }] in render order
    this.clipboard = null; // { mode: "copy" | "cut", items: [{ path, name, dir }] }
    this.dragCandidate = null; // { items: [{ path, name, dir }], x, y }
    this.dragging = null; // { items: [{ path, name, dir }] }
    this.dropTarget = null; // string (relative folder path, "" for root)
    this.lastMenuActionId = null;
    this.prompt = null; // { mode: "new-file" | "new-folder" | "rename", targetDir, oldPath, label }
    this.confirmDelete = null; // { path, name, dir }

    this.file = null;
    this.fileText = "";
    this.fileError = null;
    this.editing = false;
    this.mdPreview = true;
    this.dirty = false;
    this.truncated = false;

    this.searchQuery = "";
    this.searchResults = [];
    this.searching = false;

    this.repos = [];
    this.selectedRepo = null;
    this.repoDropdown = false;
    this.repoStatus = null;
    this.confirmDiscard = null; // { repo, files }
    this.confirmCommitAll = false;
    this.gitLoading = false;
    this.gitAgain = false;
    this.committing = false;
    this.commitMessage = "";
    this.scmClosed = new Set(); // collapsed groups
    this.scmHover = null;

    this.promptInput = InputState.new({ placeholder: "Enter name..." });
    this.promptInput.on("submit", (_e, cx) => this.submitPrompt(cx));

    this.commitInput = InputState.new({ placeholder: "Message (Enter to commit)" });
    this.commitInput.on("change", (_e, cx) => { this.commitMessage = this.commitInput.value(); cx.notify(); });
    this.commitInput.on("submit", (_e, cx) => this.commit(cx));

    this.searchInput = InputState.new({ placeholder: "Search files by name..." });
    this.searchInput.on("change", (_e, cx) => {
      this.searchQuery = this.searchInput.value();
      this.runSearch(cx);
    });
    this.searchInput.on("submit", (_e, cx) => {
      this.searchQuery = this.searchInput.value();
      this.runSearch(cx);
    });

    if (checking()) return;
    this.gitRevision = gitRevision();
    this.refresh(cx);
    cx.timer.every(10000, cx => {
      if (window()?.visible !== false) this.refresh(cx);
    });
  }

  close(_cx) {
    this.diff?.close();
    this.media?.close();
    this.code?.release();
    this.commitInput?.release();
    this.promptInput?.release();
    this.searchInput?.release();
    this.watched = null;
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    cx.spawn(async cx => {
      try {
        while (this.watched === root) {
          await watchFolder(root);
          if (this.watched === root) this.refresh(cx);
        }
      } catch {
        if (this.watched === root) this.watched = null;
      }
    });
  }

  async loadFolder(path, context) {
    const on = this.on, root = this.root;
    const entries = await listDirectory(joinFsPath(root, path), on);
    if (contextKey() !== context || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(
      path,
      entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used)))
        .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))
    );
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    if (checking() || this.loading) return;
    const { cwd, on } = location(), context = contextKey();
    if (context !== this.context) {
      this.context = context;
      this.root = cwd;
      this.on = on;
      this.entries = new Map();
      this.folders = new Set();
      this.pending = new Set();
      this.marks = {};
      this.selected = null;
      this.selectedPaths = new Set();
      this.anchorPath = null;
      this.visibleItems = [];
      this.prompt = null;
      this.confirmDelete = null;
      this.showFile(null);
      this.watched = null;
      this.error = null;
      this.limited = false;
      this.repos = [];
      this.selectedRepo = null;
      this.repoStatus = null;
      this.confirmDiscard = null;
      this.confirmCommitAll = false;
      this.searchResults = [];
    }
    if (!cwd) return;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        for (const path of ["", ...this.folders]) await this.loadFolder(path, context);
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).catch(() => null);
        const marks = {};
        if (top?.code === 0) {
          const status = await exec(
            "git",
            ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"],
            { cwd, on }
          ).catch(() => null);
          if (status?.code === 0) {
            for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
              const xy = entry.slice(0, 2);
              marks[normPath(`${top.stdout.trim()}/${entry.slice(3)}`)] = gitStatus(xy);
            }
          }
        }
        if (contextKey() !== context) return;
        this.marks = marks;
        this.error = null;
        this.watch(cwd, cx);
        if (this.tab === "git") this.refreshGit(cx);
      } catch (e) {
        if (contextKey() === context) this.error = String(e);
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  toggleFolder(path, cx) {
    this.selected = { path, dir: true };
    this.menu = null;
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) {
        if (folder === path || folder.startsWith(path + "/")) {
          this.folders.delete(folder);
          this.entries.delete(folder);
        }
      }
    } else {
      this.folders.add(path);
      if (!this.entries.has(path) && !this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.loadFolder(path, context); }
          catch (e) { if (contextKey() === context) this.error = String(e); }
          finally { this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  collapseAll(cx) {
    this.folders.clear();
    for (const k of [...this.entries.keys()]) {
      if (k !== "") this.entries.delete(k);
    }
    cx.notify();
  }

  targetDir() {
    if (!this.selected) return "";
    return this.selected.dir ? this.selected.path : parentOf(this.selected.path);
  }

  selectItem(item, modifiers, cx) {
    const ctrl = Boolean(modifiers?.control || modifiers?.platform);
    const shift = Boolean(modifiers?.shift);
    if (shift && this.anchorPath && this.visibleItems.length > 0) {
      const a = this.visibleItems.findIndex(x => x.path === this.anchorPath);
      const b = this.visibleItems.findIndex(x => x.path === item.path);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        if (!ctrl) this.selectedPaths.clear();
        for (let i = lo; i <= hi; i++) this.selectedPaths.add(this.visibleItems[i].path);
      } else {
        this.selectedPaths = new Set([item.path]);
        this.anchorPath = item.path;
      }
    } else if (ctrl) {
      if (this.selectedPaths.has(item.path)) {
        this.selectedPaths.delete(item.path);
      } else {
        this.selectedPaths.add(item.path);
      }
      this.anchorPath = item.path;
    } else {
      this.selectedPaths = new Set([item.path]);
      this.anchorPath = item.path;
    }
    this.selected = { path: item.path, dir: item.dir };
    cx?.notify();
  }

  selectedItems() {
    if (this.selectedPaths.size === 0) return this.selected ? [{ path: this.selected.path, name: baseOf(this.selected.path), dir: this.selected.dir }] : [];
    const byPath = new Map(this.visibleItems.map(x => [x.path, x]));
    const out = [];
    for (const p of this.selectedPaths) {
      const found = byPath.get(p);
      out.push(found ?? { path: p, name: baseOf(p), dir: false });
    }
    return out;
  }

  openContextMenu(item) {
    const items = menuItemsFor(item, Boolean(this.clipboard));
    openOverlay({
      frame: "none",
      mod: "vscode-sidebar",
      kind: "popup",
      at: "pointer",
      width: 196,
      height: menuHeight(items),
      props: { role: "context-menu", item, hasClipboard: Boolean(this.clipboard) },
    });
  }

  applyMenuAction(pending, cx) {
    const { action, item } = pending;
    const pasteDir = item.dir ? item.path : parentOf(item.path);
    const items = this.selectedPaths.has(item.path) && this.selectedPaths.size > 1
      ? this.selectedItems()
      : [{ path: item.path, name: item.name, dir: item.dir }];
    if (action === "open") this.showFile(item.path, cx);
    else if (action === "new-file") this.openPrompt("new-file", cx, item);
    else if (action === "new-folder") this.openPrompt("new-folder", cx, item);
    else if (action === "copy") this.doCopy(items, "copy", cx);
    else if (action === "cut") this.doCopy(items, "cut", cx);
    else if (action === "paste") this.doPaste(pasteDir, cx);
    else if (action === "rename") this.openPrompt("rename", cx, item);
    else if (action === "copy-path") copyTextToClipboard(items.map(i => joinFsPath(this.root, i.path)).join("\n"));
    else if (action === "delete") this.requestDelete(items, cx);
  }

  openPrompt(mode, cx, targetItem = null) {
    this.menu = null;
    this.confirmDelete = null;
    let targetDir = this.targetDir();
    let oldPath = null;
    let initial = "";
    let label = mode === "new-file" ? "New File" : mode === "new-folder" ? "New Folder" : "Rename";
    if (mode === "rename" && targetItem) {
      oldPath = targetItem.path;
      targetDir = parentOf(oldPath);
      initial = baseOf(oldPath);
      label = `Rename ${initial}`;
    } else if (targetItem) {
      targetDir = targetItem.dir ? targetItem.path : parentOf(targetItem.path);
    }
    this.prompt = { mode, targetDir, oldPath, label };
    this.promptInput.set_value(initial);
    this.promptInput.focus();
    cx.notify();
  }

  submitPrompt(cx) {
    if (!this.prompt || !this.root) return;
    const val = this.promptInput.value().trim();
    if (!val || val.includes("/") || val === "." || val === "..") {
      this.error = "Invalid name";
      cx.notify();
      return;
    }
    const { mode, targetDir, oldPath } = this.prompt;
    const prefix = joinFsPath(this.root, targetDir);
    const fullTarget = joinFsPath(prefix, val);
    const on = this.on;
    this.prompt = null;
    this.promptInput.blur();
    cx.spawn(async cx => {
      try {
        if (mode === "new-file") await createFile(fullTarget, on);
        else if (mode === "new-folder") await createFolder(fullTarget, on);
        else if (mode === "rename" && oldPath) await renamePath(joinFsPath(this.root, oldPath), fullTarget, on);
        if (targetDir) this.folders.add(targetDir);
        this.error = null;
        this.refresh(cx);
      } catch (e) {
        this.error = String(e);
        cx.notify();
      }
    });
  }

  doCopy(items, mode, cx) {
    const list = Array.isArray(items) ? items : [items];
    this.clipboard = { mode, items: list.map(it => ({ path: it.path, name: it.name || baseOf(it.path), dir: it.dir })) };
    cx.notify();
  }

  doPaste(destRelDir, cx) {
    if (!this.clipboard?.items?.length || !this.root) return;
    const clip = this.clipboard;
    const destDir = joinFsPath(this.root, destRelDir);
    const on = this.on;
    cx.spawn(async cx => {
      try {
        for (const it of clip.items) {
          const src = joinFsPath(this.root, it.path);
          if (clip.mode === "copy") await copyPath(src, destDir, on);
          else await movePath(src, destDir, on);
        }
        if (clip.mode === "cut") this.clipboard = null;
        if (destRelDir) this.folders.add(destRelDir);
        this.error = null;
        this.refresh(cx);
      } catch (e) {
        this.error = String(e);
        cx.notify();
      }
    });
  }

  doDropPaths(paths, destRelDir, cx) {
    if (!paths?.length || !this.root) return;
    const destDir = joinFsPath(this.root, destRelDir);
    const on = this.on;
    cx.spawn(async cx => {
      try {
        for (const src of paths) {
          await copyPath(src, destDir, on);
        }
        if (destRelDir) this.folders.add(destRelDir);
        this.error = null;
        this.refresh(cx);
      } catch (e) {
        this.error = String(e);
        cx.notify();
      }
    });
  }

  doInternalDrop(destRelDir, cx) {
    const drag = this.dragging;
    this.dragCandidate = null;
    this.dragging = null;
    this.dropTarget = null;
    if (!drag?.items?.length || !this.root) { cx.notify(); return; }
    const valid = drag.items.filter(it => {
      const srcParent = parentOf(it.path);
      return destRelDir !== srcParent && destRelDir !== it.path && !(it.dir && destRelDir.startsWith(it.path + "/"));
    });
    if (valid.length === 0) { cx.notify(); return; }
    const destDir = joinFsPath(this.root, destRelDir);
    const on = this.on;
    cx.spawn(async cx => {
      try {
        const nextSel = new Set();
        for (const it of valid) {
          await movePath(joinFsPath(this.root, it.path), destDir, on);
          nextSel.add(destRelDir ? `${destRelDir}/${it.name}` : it.name);
        }
        if (destRelDir) this.folders.add(destRelDir);
        this.selectedPaths = nextSel;
        this.error = null;
        this.refresh(cx);
      } catch (e) {
        this.error = String(e);
        cx.notify();
      }
    });
  }

  handleTreeKeyDown(e, cx) {
    if (this.tab !== "explorer" || this.file || this.prompt || this.confirmDelete) return;
    const ks = (e.keystroke || "").toLowerCase();
    const items = this.selectedItems();
    if (ks === "ctrl-c" && items.length > 0) {
      cx.stop_propagation();
      this.doCopy(items, "copy", cx);
    } else if (ks === "ctrl-x" && items.length > 0) {
      cx.stop_propagation();
      this.doCopy(items, "cut", cx);
    } else if ((ks === "ctrl-v" || ks === "ctrl-shift-v") && this.clipboard) {
      cx.stop_propagation();
      this.doPaste(this.targetDir(), cx);
    } else if (ks === "f2" && this.selected) {
      cx.stop_propagation();
      this.openPrompt("rename", cx, { path: this.selected.path, name: baseOf(this.selected.path), dir: this.selected.dir });
    } else if ((ks === "delete" || ks === "backspace") && items.length > 0) {
      cx.stop_propagation();
      this.requestDelete(items, cx);
    }
  }

  requestDelete(items, cx) {
    const list = Array.isArray(items) ? items : [items];
    this.prompt = null;
    this.confirmDelete = list.map(it => ({ path: it.path, name: it.name || baseOf(it.path), dir: it.dir }));
    cx.notify();
  }

  executeDelete(cx) {
    if (!this.confirmDelete?.length || !this.root) return;
    const targets = this.confirmDelete;
    const on = this.on;
    this.confirmDelete = null;
    cx.spawn(async cx => {
      try {
        for (const it of targets) {
          await deletePath(joinFsPath(this.root, it.path), on);
          if (this.file === it.path) this.showFile(null);
          this.selectedPaths.delete(it.path);
          if (this.selected?.path === it.path) this.selected = null;
        }
        this.error = null;
        this.refresh(cx);
      } catch (e) {
        this.error = String(e);
        cx.notify();
      }
    });
  }

  buildEditor(text, path, readonly, cx) {
    this.code?.release();
    const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
    this.code = EditorState.new({
      language: LANG[ext] ?? ext,
      readonly,
      value: text,
      font_family: settings().font_family,
      font_size: 12,
      syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 }
    });
    if (!readonly) {
      this.code.on("change", (_e, cx) => {
        if (!this.dirty) { this.dirty = true; cx.notify(); }
      });
      this.code.focus();
    }
  }

  showFile(path, cx) {
    this.code?.release();
    this.code = null;
    this.media?.close();
    this.media = null;
    this.picture = null;
    this.showPicture = Boolean(path) && isImage(path);
    this.file = path;
    this.fileText = "";
    this.fileError = null;
    this.editing = false;
    this.mdPreview = isMarkdown(path);
    this.dirty = false;
    this.truncated = false;
    if (!path || !cx) return;
    this.selected = { path, dir: false };
    const kind = mediaKind(path);
    if (kind) {
      if (this.on) this.fileError = "Audio and video play only from this computer";
      else this.media = new MediaPreview(`${this.root}/${path}`, baseOf(path), kind, theme(), cx);
      return;
    }
    const context = this.context, root = this.root, on = this.on;
    if (this.showPicture) {
      cx.spawn(async cx => {
        const picture = await loadImageFile(joinFsPath(root, path), on);
        if (this.file !== path || contextKey() !== context) return;
        this.picture = picture;
        cx.notify();
        await redrawForImage(cx, () => this.picture === picture);
      });
      if (!isTextImage(path)) return; // An SVG can also be read and edited as text.
    }
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(joinFsPath(root, path), { on });
        if (this.file !== path || contextKey() !== context) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        this.truncated = text.length > 400000;
        const shown = this.truncated ? text.slice(0, 400000) + "\n… (file truncated)" : text;
        this.fileText = shown;
        this.buildEditor(shown, path, true, cx);
      } catch {
        if (this.file === path && contextKey() === context) this.fileError = "Cannot preview this file (binary, too large, or unreadable)";
      } finally {
        cx.notify();
      }
    });
  }

  toggleEdit(cx) {
    if (!this.file || this.truncated || !this.code) return;
    this.editing = !this.editing;
    const current = this.code.value();
    this.fileText = current;
    this.buildEditor(current, this.file, !this.editing, cx);
    cx.notify();
  }

  toggleMdPreview(cx) {
    if (!this.file || !isMarkdown(this.file) || this.editing) return;
    this.mdPreview = !this.mdPreview;
    cx.notify();
  }

  saveCurrentFile(cx) {
    if (!this.file || !this.code || !this.root) return;
    const content = this.code.value();
    const fullPath = joinFsPath(this.root, this.file);
    const on = this.on;
    cx.spawn(async cx => {
      try {
        await saveFileContent(fullPath, content, on);
        this.fileText = content;
        this.dirty = false;
        this.error = null;
        this.refresh(cx);
      } catch (e) {
        this.error = String(e);
        cx.notify();
      }
    });
  }

  runSearch(cx) {
    if (!this.root || checking()) return;
    const q = this.searchQuery.trim();
    if (!q) {
      this.searchResults = [];
      this.searching = false;
      cx.notify();
      return;
    }
    const context = this.context, root = this.root, on = this.on;
    this.searching = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await searchFiles(root, q, on);
        if (contextKey() === context && this.searchQuery.trim() === q) {
          this.searchResults = res;
        }
      } catch (e) {
        if (contextKey() === context) this.error = String(e);
      } finally {
        this.searching = false;
        cx.notify();
      }
    });
  }

  refreshGit(cx) {
    if (!this.root || checking()) return;
    if (this.gitLoading) { this.gitAgain = true; return; }
    const context = this.context, root = this.root, on = this.on;
    this.gitLoading = true;
    cx.spawn(async cx => {
      try {
        const repos = await discoverRepos(root, on);
        if (contextKey() !== context) return;
        this.repos = repos;
        if (!this.selectedRepo || !repos.some(r => r.path === this.selectedRepo)) {
          const withChanges = repos.find(r => r.count > 0);
          this.selectedRepo = (withChanges || repos[0])?.path ?? null;
          this.repoStatus = null;
        }
        const repo = this.selectedRepo;
        const status = repo ? await loadRepoStatus(repo, on) : null;
        if (contextKey() === context && this.selectedRepo === repo) this.repoStatus = status;
      } catch (e) {
        if (contextKey() === context) this.error = String(e);
      } finally {
        this.gitLoading = false;
        if (this.gitAgain) { this.gitAgain = false; this.refreshGit(cx); }
        cx.notify();
      }
    });
  }

  selectRepo(repoPath, cx) {
    this.selectedRepo = repoPath;
    this.repoDropdown = false;
    this.repoStatus = null;
    this.confirmDiscard = null;
    this.confirmCommitAll = false;
    this.refreshGit(cx);
    cx.notify();
  }

  /** Shows a change in the space's diff tab, reusing the one already open. */
  openDiff(file, cx) {
    const space = spaces().find(s => s.active);
    if (!this.selectedRepo || !space) return;
    const target = { repo: this.selectedRepo, on: this.on, ...file };
    const name = diffTabName(target);
    setDiffTarget(space.id, target);
    const open = diffTab(space.id);
    if (open) {
      run("tab.rename", { id: open.id, name });
      run("tab.select", { id: open.id });
    } else {
      run("tab.new", { name, mod: "vscode-sidebar", props: { role: "diff", space: space.id } });
    }
    cx.notify();
  }

  openChangedFile(file, cx) {
    const normRoot = normPath(this.root);
    const normFull = normPath(`${this.selectedRepo}/${file.path}`);
    if (!normFull.startsWith(normRoot + "/")) {
      this.error = "This file is outside the folder shown in Explorer";
    } else {
      this.tab = "explorer";
      this.showFile(normFull.slice(normRoot.length + 1), cx);
    }
    cx.notify();
  }

  /** Runs a Git change, then refreshes this view and the diff tab whether it worked or not. */
  changeGit(cx, work) {
    cx.spawn(async cx => {
      try {
        await work();
        this.error = null;
      } catch (e) {
        this.error = String(e);
      }
      gitChanged();
      cx.notify();
    });
  }

  stage(files, cx) {
    const repo = this.selectedRepo, on = this.on;
    this.changeGit(cx, () => gitStage(repo, files.map(f => f.path), on));
  }

  unstage(files, cx) {
    const repo = this.selectedRepo, on = this.on;
    this.changeGit(cx, () => gitUnstage(repo, files.map(f => f.path), on));
  }

  askDiscard(files, cx) {
    this.confirmDiscard = { repo: this.selectedRepo, on: this.on, files };
    cx.notify();
  }

  discard(cx) {
    const { repo, on, files } = this.confirmDiscard;
    this.confirmDiscard = null;
    this.changeGit(cx, () => gitDiscard(repo, files, on));
    cx.notify();
  }

  commit(cx, all = false) {
    const message = this.commitMessage.trim(), groups = this.repoStatus?.groups;
    if (!message || !groups || this.committing || groups.merge.length) return;
    if (!groups.staged.length && !all) {
      this.confirmCommitAll = groups.changes.length > 0;
      cx.notify();
      return;
    }
    const repo = this.selectedRepo, on = this.on;
    this.confirmCommitAll = false;
    this.committing = true;
    this.changeGit(cx, async () => {
      try {
        await gitCommit(repo, message, all, on);
        this.commitMessage = "";
        this.commitInput.set_value("");
      } finally {
        this.committing = false;
      }
    });
    cx.notify();
  }

  rows(prefix, depth, out, t) {
    if (prefix === "") this.visibleItems = [];
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      this.visibleItems.push({ path, name: entry.name, dir: entry.dir });
      const open = this.folders.has(path);
      const mark = this.marks[normPath(`${this.root}/${path}`)];
      const isSelected = this.selectedPaths.has(path);
      const isCut =
        (this.clipboard?.mode === "cut" && this.clipboard.items.some(i => i.path === path)) ||
        Boolean(this.dragging?.items?.some(i => i.path === path));
      const isDropHere = this.dragging && entry.dir && this.dropTarget === path;
      out.push(
        h_flex().id(`file-${path}`).h(26).flex_none().pl(8 + depth * 16).pr(8).gap(6).items_center().rounded(3).cursor_pointer()
          .when(isDropHere, el => el.bg(t.accent + "38").border(1).border_color(t.accent))
          .when(!isDropHere && isSelected, el => el.bg(t.accent + "22"))
          .hover(s => s.bg(isSelected ? t.accent + "2a" : t.foreground + "14"))
          .on_mouse_down("left", (e, cx) => {
            this.handle?.focus();
            const item = { path, name: entry.name, dir: entry.dir };
            const hasMod = Boolean(e.modifiers?.shift || e.modifiers?.control || e.modifiers?.platform);
            if (hasMod || !this.selectedPaths.has(path) || this.selectedPaths.size <= 1) {
              this.selectItem(item, e.modifiers, cx);
            } else {
              this.selected = { path, dir: entry.dir };
            }
            const dragItems = this.selectedPaths.has(path) ? this.selectedItems() : [item];
            this.dragCandidate = { items: dragItems, x: e.position.x, y: e.position.y };
            cx.notify();
          })
          .on_mouse_move((_e, cx) => {
            if (!this.dragging) return;
            const target = entry.dir ? path : parentOf(path);
            if (this.dropTarget !== target) {
              this.dropTarget = target;
              cx.notify();
            }
          })
          .on_mouse_up("left", (_e, cx) => {
            if (this.dragging) {
              cx.stop_propagation();
              const target = entry.dir ? path : parentOf(path);
              this.doInternalDrop(target, cx);
            }
          })
          .on_drop((e, cx) => {
            if (e?.paths?.length) {
              cx.stop_propagation();
              const target = entry.dir ? path : parentOf(path);
              this.doDropPaths(e.paths, target, cx);
            }
          })
          .on_click((e, cx) => {
            if (this.dragging) return;
            this.handle?.focus();
            if (e.click_count >= 2) {
              entry.dir ? this.toggleFolder(path, cx) : this.showFile(path, cx);
            }
          })
          .on_mouse_down("right", (e, cx) => {
            cx.stop_propagation();
            this.handle?.focus();
            const item = { path, name: entry.name, dir: entry.dir };
            if (!this.selectedPaths.has(path)) {
              this.selectItem(item, null, cx);
            } else {
              this.selected = { path, dir: entry.dir };
            }
            this.openContextMenu(item);
            cx.notify();
          })
          .child(entry.dir
            ? div().id(`chev-${path}`).w(14).h(20).flex().items_center().justify_center().flex_none()
                .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.toggleFolder(path, cx); })
                .child(svg(`mods/vscode-sidebar/chevron-${open ? "down" : "right"}.svg`).size(12).text_color(t.dim))
            : div().w(14).flex_none())
          .child(image(`mods/vscode-sidebar/icons/${entry.dir ? folderAppearance(entry.name, open) : fileAppearance(entry.name).icon}.svg`).size(15).flex_none())
          .child(div().flex_1().min_w(0).truncate().text_color(isCut ? t.dim : statusColor(mark, t)).child(entry.name))
          .when(Boolean(mark), el => el.child(div().text_size(11).text_color(statusColor(mark, t)).child(mark)))
      );
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  renderPicture(t) {
    const { src, error } = this.picture ?? {}, { width, height, facts } = fitImage(this.picture, this.pictureBox ?? { width: 300, height: 300 });
    return v_flex().flex_1().min_h(0)
      .child(div().id("picture-area").flex_1().min_h(0).w_full().overflow_hidden().flex().items_center().justify_center()
        .on_size_change((s, cx) => {
          const zoom = settings().zoom || 1;
          this.pictureBox = { width: Math.max(1, s.width / zoom - 24), height: Math.max(1, s.height / zoom - 24) };
          cx.notify();
        })
        .child(src ? image(src).w(width).h(height).flex_none() : div().w_full().p(12).text_center().text_size(12).text_color(t.dim).child(error ?? "Loading image…")))
      .when(Boolean(facts), el => el.child(div().flex_none().px(10).py(6).border_t(1).border_color(t.border).text_size(11).text_color(t.muted).child(facts)));
  }

  renderExplorer(t) {
    if (this.file) {
      return v_flex().flex_1().min_h(0)
        .child(h_flex().h(32).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
          .child(div().id("files-back").px(4).cursor_pointer().text_color(t.muted).hover(s => s.text_color(t.foreground))
            .on_click((_e, cx) => { this.showFile(null); cx.notify(); }).child("←"))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(this.file))
          .when(!this.editing && Boolean(this.code) && isMarkdown(this.file), el =>
            el.child(actionBtn("file-md-preview", this.mdPreview ? "Raw" : "Preview", t, cx => this.toggleMdPreview(cx))))
          .when(!this.editing && Boolean(this.code) && isImage(this.file), el =>
            el.child(actionBtn("file-picture", this.showPicture ? "Raw" : "Preview", t, cx => { this.showPicture = !this.showPicture; cx.notify(); })))
          .when(!this.truncated && Boolean(this.code), el =>
            el.child(actionBtn("file-edit-toggle", this.editing ? "Read-only" : "Edit", t, cx => this.toggleEdit(cx))))
          .when(this.editing && this.dirty, el =>
            el.child(actionBtn("file-save", "Save", t, cx => this.saveCurrentFile(cx)))))
        .child(this.media ? this.media.render(t) : this.showPicture && !this.editing ? this.renderPicture(t) : this.code
          ? (!this.editing && this.mdPreview && isMarkdown(this.file)
            ? v_flex().id("md-preview-scroll").flex_1().min_h(0).overflow_y_scrollbar().p(12).text_size(13).text_color(t.foreground)
              .child(TextView.markdown(`md-preview-${this.file}`, this.fileText).selectable(true))
            : Editor.new(this.code).flex_1().min_h(0))
          : div().p(12).text_color(t.dim).child(this.fileError || "Loading file…"));
    }

    return v_flex().flex_1().min_h(0)
      .child(h_flex().h(32).flex_none().px(8).gap(4).items_center().border_b(1).border_color(t.border)
        .child(iconBtn("tb-new-file", "mods/vscode-sidebar/icons/ui-new-file.svg", t, cx => this.openPrompt("new-file", cx)))
        .child(iconBtn("tb-new-dir", "mods/vscode-sidebar/icons/ui-new-folder.svg", t, cx => this.openPrompt("new-folder", cx)))
        .when(Boolean(this.clipboard), el => el.child(iconBtn("tb-paste", "mods/vscode-sidebar/icons/ui-paste.svg", t, cx => this.doPaste(this.targetDir(), cx))))
        .child(div().flex_1())
        .child(iconBtn("tb-collapse", "mods/vscode-sidebar/icons/ui-collapse.svg", t, cx => this.collapseAll(cx)))
        .child(iconBtn("tb-refresh", "mods/vscode-sidebar/icons/ui-refresh.svg", t, cx => this.refresh(cx))))
      .when(Boolean(this.prompt), el =>
        el.child(v_flex().flex_none().mx(6).mt(4).p(6).gap(4).rounded(6).bg(t.chrome).border(1).border_color(t.accent)
          .child(div().text_size(11).text_color(t.accent).child(this.prompt.label))
          .child(h_flex().gap(6).items_center()
            .child(div().flex_1().min_w(0).child(Input.new(this.promptInput)))
            .child(actionBtn("prompt-ok", "OK", t, cx => this.submitPrompt(cx)))
            .child(actionBtn("prompt-cancel", "✕", t, cx => { this.prompt = null; this.promptInput.blur(); cx.notify(); })))))
      .when(Boolean(this.confirmDelete?.length), el =>
        el.child(h_flex().flex_none().mx(6).mt(4).p(6).gap(6).items_center().rounded(6).bg(t.ansi1 + "18").border(1).border_color(t.ansi1)
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.foreground)
            .child(this.confirmDelete.length === 1 ? `Delete "${this.confirmDelete[0].name}"?` : `Delete ${this.confirmDelete.length} items?`))
          .child(actionBtn("del-confirm", "Delete", t, cx => this.executeDelete(cx), true))
          .child(actionBtn("del-cancel", "Cancel", t, cx => { this.confirmDelete = null; cx.notify(); }))))
      .when(Boolean(this.dragging?.items?.length), el =>
        el.child(div().flex_none().px(10).py(4).bg(t.accent + "22").border_b(1).border_color(t.accent).text_size(11).text_color(t.accent)
          .child(`Moving ${this.dragging.items.length === 1 ? `"${this.dragging.items[0].name}"` : `${this.dragging.items.length} items`} → ${this.dropTarget || "(root)"}`)))
      .child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6)
        .on_mouse_move((_e, cx) => {
          if (this.dragging && this.dropTarget !== "") {
            this.dropTarget = "";
            cx.notify();
          }
        })
        .on_mouse_up("left", (_e, cx) => {
          if (this.dragging) this.doInternalDrop(this.dropTarget ?? "", cx);
        })
        .on_drop((e, cx) => {
          if (e?.paths?.length) this.doDropPaths(e.paths, "", cx);
        })
        .children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el =>
          el.child(div().p(8).text_size(12).text_color(t.dim).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
        .when(this.limited, el =>
          el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total"))));
  }

  renderSearch(t) {
    return v_flex().flex_1().min_h(0)
      .child(h_flex().flex_none().p(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().min_w(0).child(Input.new(this.searchInput)))
        .when(Boolean(this.searchQuery), el =>
          el.child(actionBtn("search-clear", "✕", t, cx => {
            this.searchQuery = "";
            this.searchInput.set_value("");
            this.searchResults = [];
            cx.notify();
          }))))
      .child(v_flex().id("search-results").flex_1().min_h(0).overflow_y_scrollbar().p(6).gap(2)
        .when(this.searching, el => el.child(div().p(8).text_size(12).text_color(t.dim).child("Searching…")))
        .when(!this.searching && !this.searchQuery.trim(), el =>
          el.child(div().p(8).text_size(12).text_color(t.dim).child("Type a filename or path to search across the workspace.")))
        .when(!this.searching && Boolean(this.searchQuery.trim()) && this.searchResults.length === 0, el =>
          el.child(div().p(8).text_size(12).text_color(t.dim).child("No matching files found.")))
        .children(this.searchResults.map(relPath =>
          h_flex().id(`sr-${relPath}`).h(26).flex_none().px(8).gap(6).items_center().rounded(3).cursor_pointer()
            .hover(s => s.bg(t.foreground + "14"))
            .on_click((_e, cx) => { this.tab = "explorer"; this.showFile(relPath, cx); })
            .child(image(`mods/vscode-sidebar/icons/${fileAppearance(relPath).icon}.svg`).size(15).flex_none())
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(baseOf(relPath)))
            .child(div().max_w(140).truncate().text_size(11).text_color(t.dim).child(parentOf(relPath)))
        )));
  }

  renderGit(t) {
    const activeRepo = this.repos.find(r => r.path === this.selectedRepo) || null;

    return v_flex().flex_1().min_h(0)
      .child(h_flex().h(34).flex_none().px(8).gap(6).items_center().border_b(1).border_color(t.border)
        .child(h_flex().id("repo-picker-btn").flex_1().min_w(0).px(8).py(4).rounded(4).cursor_pointer().items_center().gap(6)
          .bg(t.foreground + "10").hover(s => s.bg(t.foreground + "1c"))
          .on_click((_e, cx) => { this.repoDropdown = !this.repoDropdown; cx.notify(); })
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground)
            .child(activeRepo ? `${activeRepo.name} (${this.repoStatus?.branch || activeRepo.branch})` : "No git repository"))
          .when(this.repos.length > 1, el =>
            el.child(div().text_size(10).text_color(t.accent).child(`${this.repos.length} repos`)))
          .child(div().text_size(10).text_color(t.dim).child(this.repoDropdown ? "▲" : "▼")))
        .child(actionBtn("git-refresh", "↻", t, cx => this.refreshGit(cx))))
      .when(this.repoDropdown, el =>
        el.child(v_flex().flex_none().max_h(180).overflow_y_scrollbar().mx(6).mt(4).p(4).gap(2).rounded(6).bg(t.chrome).border(1).border_color(t.border)
          .when(this.repos.length === 0, box => box.child(div().p(6).text_size(12).text_color(t.dim).child("No Git repositories found under this folder.")))
          .children(this.repos.map(repo =>
            h_flex().id(`repo-${repo.path}`).h(26).px(8).gap(6).items_center().rounded(4).cursor_pointer()
              .when(repo.path === this.selectedRepo, el => el.bg(t.accent + "22"))
              .hover(s => s.bg(t.foreground + "14"))
              .on_click((_e, cx) => this.selectRepo(repo.path, cx))
              .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(repo.relPath === "." ? repo.name : repo.relPath))
              .child(div().text_size(11).text_color(t.dim).child(repo.branch))
              .when(repo.count > 0, row => row.child(div().px(5).py(1).rounded(8).bg(t.accent + "26").text_size(10).text_color(t.accent).child(String(repo.count))))
          ))))
      .when(!activeRepo && !this.gitLoading, el =>
        el.child(div().p(12).text_size(12).text_color(t.dim).child("No Git repositories found in this directory.")))
      .when(Boolean(activeRepo), el => el.child(renderScm(this, t)));
  }

  renderPopupMenu(t) {
    const p = props();
    const item = p?.item;
    if (!item) return div();
    const items = menuItemsFor(item, Boolean(p?.hasClipboard));
    return v_flex().id("ctx-popup").size_full().p(6).gap(0).rounded(6).bg(t.chrome).border(1).border_color(t.border)
      .children(items.map((it, idx) =>
        it.sep
          ? div().h(1).my(4).bg(t.border)
          : h_flex().id(`pm-${idx}-${it.action}`).h(28).px(10).items_center().rounded(4).cursor_pointer()
              .text_size(12).text_color(it.danger ? t.ansi1 : t.foreground)
              .hover(s => s.bg(it.danger ? t.ansi1 + "22" : t.foreground + "14"))
              .on_click(() => {
                setShared("vscode-sidebar.menuAction", { id: Date.now() + Math.random(), action: it.action, item });
                closeOverlay(p.overlay);
              })
              .child(it.label)
      ));
  }

  render(cx) {
    const t = theme();
    if (this.isPopup) return this.renderPopupMenu(t);
    if (this.diff) return this.diff.render(cx);
    if (!checking()) {
      if (gitRevision() !== this.gitRevision) {
        this.gitRevision = gitRevision();
        if (this.loading && this.tab === "git") this.refreshGit(cx);
        else this.refresh(cx);
      }
      if (contextKey() !== this.context) this.refresh(cx);
      const pending = shared("vscode-sidebar.menuAction");
      if (pending && pending.id !== this.lastMenuActionId) {
        this.lastMenuActionId = pending.id;
        cx.spawn(async cx => { this.applyMenuAction(pending, cx); });
      }
    }
    return v_flex().id("vscode-sidebar").size_full().min_h(0).rounded(0).overflow_hidden()
      .bg(t.background).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_key_down((e, cx) => this.handleTreeKeyDown(e, cx))
      .on_window_mouse_move((e, cx) => {
        if (this.dragCandidate && !this.dragging) {
          const dx = Math.abs(e.position.x - this.dragCandidate.x);
          const dy = Math.abs(e.position.y - this.dragCandidate.y);
          if (dx > 5 || dy > 5) {
            this.dragging = { items: this.dragCandidate.items };
            cx.notify();
          }
        }
      })
      .on_window_mouse_up("left", (_e, cx) => {
        if (this.dragCandidate || this.dragging) {
          this.dragCandidate = null;
          this.dragging = null;
          this.dropTarget = null;
          cx.notify();
        }
      })
      .child(h_flex().h(40).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .child(chip("tab-explorer", "Explorer", this.tab === "explorer", t, cx => { this.tab = "explorer"; cx.notify(); }))
        .child(chip("tab-search", "Search", this.tab === "search", t, cx => { this.tab = "search"; this.searchInput.focus(); cx.notify(); }))
        .child(chip("tab-git", `Git${this.repos.length > 1 ? ` (${this.repos.length})` : ""}`, this.tab === "git", t, cx => { this.tab = "git"; this.refreshGit(cx); cx.notify(); }))
        .child(div().flex_1().min_w(0).truncate().text_right().text_size(11).text_color(t.dim).child(this.root?.split(/[\\/]/).pop() ?? "")))
      .when(Boolean(this.error) && this.tab !== "explorer", el =>
        el.child(div().px(10).py(4).bg(t.ansi1 + "20").text_size(11).text_color(t.ansi1).child(this.error)))
      .when(this.tab === "explorer", el => el.child(this.renderExplorer(t)))
      .when(this.tab === "search", el => el.child(this.renderSearch(t)))
      .when(this.tab === "git", el => el.child(this.renderGit(t)));
  }
}
