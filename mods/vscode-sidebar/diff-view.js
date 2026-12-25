// The diff editor: a tab in the main area, like the one VS Code opens from Source Control.
import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, TextView, v_virtual_list, VirtualListScrollHandle } from "gpui-base";
import { checking, nextCommand, panes, run, settings, shared, setShared, spaces, theme, watchFolder, window } from "herdr";
import { fileAppearance } from "./appearance.js";
import { loadDiff, loadRepoStatus, gitStage, gitUnstage } from "./git.js";
import { decorate, layoutFile, layoutRows, pacer, parseDiff, pieces, sideText } from "./diff.js";
import { fitImage, isImage, isTextImage, loadImages, redrawForImage } from "./images.js";

const TARGETS = "vscode-sidebar.diff";
const REVISION = "vscode-sidebar.gitRevision";
const SPLIT_MIN_WIDTH = 900; // Below this VS Code falls back to inline too.
const RULER = 12;
const MARKDOWN = /\.(md|mdx|markdown|mdown|mkd)$/i;
const MAX_MARKS = 400;
const STUCK = 60000; // A load Herdr had to stop never reports back.
const SYNTAX = { keyword: "ansi5", string: "ansi2", comment: "dim", function: "ansi4", type: "ansi3", number: "ansi1", property: "ansi6" };

/** What the diff tab of a space shows: {repo, on, path, section, letter}. */
export const diffTarget = space => shared(TARGETS)?.[space] ?? null;

export function setDiffTarget(space, target) {
  const open = new Set(spaces().map(s => s.id)), all = shared(TARGETS) ?? {};
  setShared(TARGETS, { ...Object.fromEntries(Object.entries(all).filter(([id]) => open.has(id))), [space]: target });
}

/** Tells the sidebar and every diff tab that the index or working tree changed. */
export const gitChanged = () => setShared(REVISION, Date.now() + Math.random());
export const gitRevision = () => shared(REVISION) ?? 0;

export function sectionLabel(target) {
  if (target.section === "staged") return "Index";
  if (target.section === "merge") return "Merge Changes";
  return target.letter === "U" ? "Untracked" : "Working Tree";
}

const DIFF_TAB = /\((Index|Working Tree|Untracked|Merge Changes)\)$/;

/** The space's diff tab, or null. Its name tells it from a sidebar someone put in a tab. */
export function diffTab(space) {
  const mine = new Set(panes().filter(p => p.mod === "vscode-sidebar").map(p => p.tab));
  return spaces().find(s => s.id === space)?.tabs.find(tab => mine.has(tab.id) && DIFF_TAB.test(tab.name)) ?? null;
}

export const diffTabName = target => `${target.path.split("/").pop()} (${sectionLabel(target)})`;

function renameDiffTab(space, target) {
  const tab = diffTab(space), name = diffTabName(target);
  if (tab && tab.name !== name) run("tab.rename", { id: tab.id, name });
}

const keyOf = target => target ? JSON.stringify([target.repo, target.on, target.path, target.section]) : null;

export class DiffView {
  constructor(space, cx) {
    this.space = space;
    this.handle = cx.focus_handle();
    this.scroll = VirtualListScrollHandle.new();
    this.split = localStorage.getItem("diff.split") !== "false";
    this.fold = localStorage.getItem("diff.fold") !== "false";
    this.preview = false; // Markdown as it reads, instead of the diff
    this.full = false; // the whole file instead of the diff
    this.width = 0;
    this.reset(null);
    if (checking()) return;
    this.revision = gitRevision();
    cx.spawn(async cx => {
      for (;;) {
        if (await nextCommand() === "focus") this.handle.focus();
        cx.notify();
      }
    });
    cx.timer.every(10000, cx => { if (window()?.visible !== false) this.load(cx); });
  }

  close() {
    this.closed = true;
    this.pendingWatch?.cancel();
    this.scroll.release();
  }

  reset(target) {
    this.target = target;
    this.key = keyOf(target);
    this.raw = null;
    this.diff = null;
    this.rows = [];
    this.changes = [];
    this.current = -1;
    this.expanded = new Set();
    this.offsetX = 0;
    this.error = null;
    this.loaded = false;
    this.files = [];
    this.picture = Boolean(target) && isImage(target.path) && !isTextImage(target.path); // show the image, not its diff
    this.images = null;
    this.imagesFor = null;
  }

  get showsImage() { return Boolean(this.file) && isImage(this.file.path) && (this.picture || Boolean(this.diff?.binary)); }

  get showsMarkdown() {
    return this.preview && Boolean(this.file) && MARKDOWN.test(this.file.path) && Boolean(this.diff) && this.diff.blocks.length > 0;
  }

  /** Reads both versions once per diff: its header names the contents. */
  loadPictures(cx) {
    if (!this.showsImage) return;
    const file = this.file, wanted = JSON.stringify([this.target.repo, this.target.on, file, this.raw]);
    if (this.imagesFor === wanted) return;
    this.imagesFor = wanted;
    const { repo, on } = this.target;
    cx.spawn(async cx => {
      const images = await loadImages(repo, file, on);
      if (this.closed || this.imagesFor !== wanted) return;
      this.images = images;
      cx.notify();
      await redrawForImage(cx, () => !this.closed && this.images === images);
    });
  }

  watch(cx) {
    const { repo, on } = this.target;
    if (on || this.watched === repo) return;
    this.pendingWatch?.cancel();
    this.watched = repo;
    cx.spawn(async cx => {
      try {
        while (!this.closed && this.watched === repo) {
          const pending = this.pendingWatch = watchFolder(repo);
          const paths = await pending;
          if (this.closed || this.watched !== repo) return;
          if (paths.length) this.load(cx);
          await cx.sleep(300);
        }
      } catch {
        if (this.watched === repo) this.watched = null; // The timer keeps it fresh.
      }
    });
  }

  load(cx) {
    if (!this.target) return;
    if (this.loading && Date.now() - this.loadingAt < STUCK) { this.again = true; return; }
    const target = this.target, key = this.key;
    this.loading = true;
    this.loadingAt = Date.now();
    cx.spawn(async cx => {
      try {
        const status = await loadRepoStatus(target.repo, target.on);
        const files = [...status.groups.merge, ...status.groups.staged, ...status.groups.changes];
        // Staging moves a file to the other group: follow it there.
        const file = files.find(f => f.path === target.path && f.section === target.section) ?? files.find(f => f.path === target.path);
        const raw = file ? await loadDiff(target.repo, file, target.on) : "";
        if (this.closed || this.key !== key) return;
        this.files = files;
        this.file = file ?? null;
        if (file && file.section !== target.section) {
          this.target = { ...target, ...file };
          this.key = keyOf(this.target);
          setDiffTarget(this.space, this.target);
        }
        if (file) renameDiffTab(this.space, this.target);
        this.error = null;
        const current = this.key;
        if (raw !== this.raw) {
          const pace = pacer(() => cx.sleep(1));
          const diff = await decorate(await parseDiff(raw, pace), target.path, pace);
          if (this.closed || this.key !== current) return;
          this.raw = raw;
          this.diff = diff;
          this.texts = null;
          this.expanded = new Set();
          this.layout();
        }
        this.loadPictures(cx);
        if (!this.loaded) {
          this.loaded = true;
          this.goTo(0);
        }
      } catch (e) {
        if (this.key === key) this.error = String(e);
      } finally {
        this.loading = false;
        if (this.again && !this.closed) { this.again = false; this.load(cx); }
        cx.notify();
      }
    });
  }

  get sideBySide() { return !this.full && this.split && this.width >= SPLIT_MIN_WIDTH; }

  layout() {
    if (!this.diff) return;
    const { rows, changes } = this.full
      ? layoutFile(this.diff.blocks)
      : layoutRows(this.diff.blocks, { split: this.sideBySide, fold: this.fold, expanded: this.expanded });
    this.rows = rows;
    this.changes = changes;
    this.current = Math.min(this.current, changes.length - 1);
    let longest = 0, number = 0;
    for (const block of this.diff.blocks) {
      for (const line of [...(block.lines ?? []), ...(block.del ?? []), ...(block.add ?? [])]) {
        longest = Math.max(longest, line.text.length);
        number = Math.max(number, line.old ?? 0, line.new ?? 0);
      }
    }
    this.longest = longest;
    this.digits = Math.max(3, String(number).length);
  }

  goTo(index) {
    if (!this.changes.length) return;
    this.current = (index + this.changes.length) % this.changes.length;
    this.scroll.scroll_to_item(this.changes[this.current].first, "center");
  }

  step(by, cx) {
    this.goTo(this.current + by);
    cx.notify();
  }

  toggleFull(cx) {
    this.full = !this.full;
    this.layout();
    this.goTo(Math.max(0, this.current));
    cx.notify();
  }

  fileIndex() {
    return this.files.findIndex(f => f.path === this.file?.path && f.section === this.file?.section);
  }

  stepFile(by) {
    if (!this.files.length) return;
    const at = this.fileIndex(), next = at < 0 ? 0 : (at + by + this.files.length) % this.files.length;
    setDiffTarget(this.space, { repo: this.target.repo, on: this.target.on, ...this.files[next] });
  }

  toggleStage(cx) {
    const { repo, on } = this.target, file = this.file;
    if (!file) return;
    cx.spawn(async cx => {
      try {
        await (file.section === "staged" ? gitUnstage : gitStage)(repo, [file.path], on);
        gitChanged();
      } catch (e) { this.error = String(e); }
      cx.notify();
    });
  }

  pan(by, cx) {
    const size = settings().font_size * 0.62;
    const view = (this.sideBySide ? this.width / 2 : this.width) - this.gutter() * (this.sideBySide || this.full ? 1 : 2) - RULER;
    const next = Math.max(0, Math.min(this.offsetX + by, Math.max(0, (this.longest ?? 0) * size + 60 - view)));
    if (next !== this.offsetX) { this.offsetX = next; cx.notify(); }
  }

  onKey(e, cx) {
    const actions = {
      "f7": () => this.step(1, cx), "shift-f7": () => this.step(-1, cx),
      "alt-f5": () => this.step(1, cx), "alt-shift-f5": () => this.step(-1, cx), "shift-alt-f5": () => this.step(-1, cx),
      "right": () => this.pan(60, cx), "left": () => this.pan(-60, cx)
    };
    const action = actions[(e.keystroke || "").toLowerCase()];
    if (action) { cx.stop_propagation(); action(); }
  }

  gutter() { return Math.ceil((this.digits ?? 3) * settings().font_size * 0.62) + 14; }

  button(id, icon, tip, t, onClick, active = false) {
    return div().id(id).size(24).flex_none().flex().items_center().justify_center().rounded(4).cursor_pointer()
      .when(active, el => el.bg(t.accent + "28"))
      .text_color(active ? t.accent : t.muted)
      .hover(s => s.bg(t.foreground + "18").text_color(t.foreground))
      .tooltip(tip).on_click((_e, cx) => onClick(cx))
      .child(svg(`mods/vscode-sidebar/icons/ui-${icon}.svg`).size(14));
  }

  textButton(id, label, tip, active, t, onClick) {
    return div().id(id).flex_none().h(24).px(8).flex().items_center().rounded(4).cursor_pointer().text_size(11)
      .bg(active ? t.accent + "28" : t.foreground + "12").text_color(active ? t.accent : t.foreground)
      .hover(s => s.bg(active ? t.accent + "38" : t.foreground + "22"))
      .tooltip(tip).on_click((_e, cx) => onClick(cx)).child(label);
  }

  number(value, t) {
    return div().w(this.gutter()).flex_none().pr(8).text_right().text_color(t.dim).child(value === undefined ? "" : String(value));
  }

  code(line, sign, t) {
    const mark = sign === "+" ? t.ansi2 + "48" : t.ansi1 + "48";
    return h_flex().flex_1().min_w(0).h_full().overflow_hidden()
      .child(div().w(14).flex_none().text_color(sign === "+" ? t.ansi2 : t.ansi1).child(sign === " " ? "" : sign))
      .child(div().flex_1().min_w(0).h_full().overflow_hidden()
        .child(h_flex().h_full().flex_none().ml(-this.offsetX).whitespace_nowrap()
          .children(pieces(line).map(([text, color, changed]) =>
            div().flex_none().text_color(t[SYNTAX[color]] ?? t.foreground).when(changed && sign !== " ", el => el.bg(mark).rounded(2)).child(text)))
          .when(Boolean(line.noEol) && sign !== " ", el => el.child(div().flex_none().pl(8).text_color(t.dim).child("no newline at end of file")))));
  }

  half(line, sign, number, t) {
    const side = h_flex().flex_1().min_w(0).h_full().overflow_hidden();
    if (!line) return side.bg(t.foreground + "0a");
    return side.when(sign !== " ", el => el.bg((sign === "+" ? t.ansi2 : t.ansi1) + "1c"))
      .child(this.number(number, t)).child(this.code(line, sign, t));
  }

  row(row, t, height) {
    if (row.kind === "fold" || row.kind === "gap") {
      return h_flex().w_full().h(height).px(12).gap(8).items_center().bg(t.accent + "12").text_color(t.muted)
        .when(row.kind === "fold", el => el.cursor_pointer().child(svg("mods/vscode-sidebar/icons/ui-fold.svg").size(12)))
        .child(row.kind === "fold" ? `${row.count} unchanged lines` : "⋯");
    }
    if (row.kind === "full") {
      return h_flex().w_full().h(height).relative()
        .child(this.number(row.line.new ?? row.line.old, t)).child(this.code(row.line, " ", t))
        .when(Boolean(row.mark), el => el.child(div().absolute().left(0).top(0).w(3).h(height).bg(row.mark === "add" ? t.ansi2 : t.ansi3)))
        .when(row.cut, el => el.child(div().absolute().left(0).top(0).w(10).h(3).bg(t.ansi1)));
    }
    if (row.kind === "pair") {
      return h_flex().w_full().h(height)
        .child(this.half(row.left, row.changed ? "-" : " ", row.left?.old, t))
        .child(div().w(1).h_full().flex_none().bg(t.border))
        .child(this.half(row.right, row.changed ? "+" : " ", row.right?.new, t));
    }
    const { line, sign } = row;
    return h_flex().w_full().h(height)
      .when(sign !== " ", el => el.bg((sign === "+" ? t.ansi2 : t.ansi1) + "1c"))
      .child(this.number(line.old, t)).child(this.number(line.new, t)).child(this.code(line, sign, t));
  }

  /** Where the changes are in the whole file. A press jumps there. */
  ruler(t) {
    const body = this.bodyHeight ?? 0, rowHeight = Math.ceil(settings().font_size * 1.6);
    // A file shorter than the view keeps its marks beside its lines.
    const total = Math.max(1, this.rows.length), height = Math.min(body, total * rowHeight);
    return div().id("diff-ruler").w(RULER).h_full().flex_none().relative().border_l(1).border_color(t.border).cursor_pointer()
      .on_mouse_down("left", (e, cx) => {
        if (!e.local_position || !e.bounds) return;
        const row = Math.floor(e.local_position.y / e.bounds.height * body / Math.max(1, height) * total);
        this.scroll.scroll_to_item(Math.max(0, Math.min(total - 1, row)), "center");
        cx.notify();
      })
      .children(this.changes.slice(0, 400).map(change =>
        div().absolute().left(2).w(RULER - 5).top(change.first / total * height).h(Math.max(3, (change.end - change.first) / total * height))
          .bg((change.add && change.del ? t.ansi3 : change.add ? t.ansi2 : t.ansi1) + "b0")));
  }

  message(text, t) {
    return div().flex_1().min_h(0).p(16).text_size(13).text_color(t.dim).child(text);
  }

  imageSide(id, title, version, color, t) {
    const box = this.imageBox ?? { width: 300, height: 300 };
    const { width, height, facts } = fitImage(version, box);
    return v_flex().flex_1().min_w(0).h_full()
      .child(h_flex().h(28).flex_none().px(12).gap(8).items_center().bg(color + "1c").text_size(11)
        .child(div().flex_none().text_color(color).child(title))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(facts)))
      .child(div().id(id).flex_1().min_h(0).w_full().overflow_hidden().flex().items_center().justify_center()
        .on_size_change((s, cx) => {
          const zoom = settings().zoom || 1;
          this.imageBox = { width: Math.max(1, s.width / zoom - 32), height: Math.max(1, s.height / zoom - 32) };
          cx.notify();
        })
        .child(version?.src
          ? image(version.src).w(width).h(height).flex_none()
          : div().w_full().p(16).text_center().text_size(12).text_color(t.dim).child(version?.error ?? "Loading image…")));
  }

  imageBody(t) {
    const { before, after } = this.images ?? {}, { letter } = this.file;
    const old = letter !== "U" && letter !== "A", now = letter !== "D";
    return h_flex().flex_1().min_h(0).w_full().items_stretch()
      .when(old, el => el.child(this.imageSide("image-before", now ? "Before" : "Deleted", before, t.ansi1, t)))
      .when(old && now, el => el.child(div().w(1).h_full().flex_none().bg(t.border)))
      .when(now, el => el.child(this.imageSide("image-after", old ? "After" : "Added", after, t.ansi2, t)));
  }

  markdownSide(id, title, side, marked, color, t) {
    const { text, ranges } = side;
    const view = TextView.markdown(`${id}-${this.key}`, text).selectable(true);
    if (marked) for (const [from, to] of ranges.slice(0, MAX_MARKS)) view.highlight_range(from, to, color + "38");
    return v_flex().flex_1().min_w(0).h_full()
      .child(h_flex().h(28).flex_none().px(16).items_center().bg(color + "1c").text_size(11).text_color(color).child(title))
      .child(v_flex().id(id).flex_1().min_h(0).overflow_y_scrollbar().px(20).py(14).text_size(14).child(view));
  }

  markdownBody(t) {
    const { letter } = this.file, old = letter !== "U" && letter !== "A", now = letter !== "D";
    this.texts ??= { before: sideText(this.raw, "-"), after: sideText(this.raw, "+") };
    const both = old && now && this.split && this.width >= SPLIT_MIN_WIDTH;
    return h_flex().flex_1().min_h(0).w_full().items_stretch()
      .when(both || !now, el => el.child(this.markdownSide("md-before", now ? "Before" : "Deleted", this.texts.before, now, t.ansi1, t)))
      .when(both, el => el.child(div().w(1).h_full().flex_none().bg(t.border)))
      .when(now, el => el.child(this.markdownSide("md-after", old ? "After" : "Added", this.texts.after, old, t.ansi2, t)));
  }

  body(t) {
    if (this.error && !this.diff) return this.message(this.error, t);
    if (!this.diff) return this.message("Loading diff…", t);
    if (!this.file) return this.message("No changes left in this file.", t);
    if (this.showsImage) return this.imageBody(t);
    if (this.showsMarkdown) return this.markdownBody(t);
    if (this.diff.binary) return this.message("Binary file · no text diff", t);
    if (!this.rows.length) return this.message(this.file.letter === "U" || this.file.letter === "A" ? "Empty file" : "No text changes (mode or metadata only).", t);
    const size = settings().font_size, height = Math.ceil(size * 1.6);
    return h_flex().id("diff-body").flex_1().min_h(0).w_full().items_stretch().font_family(settings().font_family ?? "JetBrains Mono").text_size(size)
      .on_size_change((s, cx) => { this.bodyHeight = s.height / (settings().zoom || 1); cx.notify(); })
      .on_scroll_wheel((e, cx) => { if (Math.abs(e.delta.x) > Math.abs(e.delta.y)) this.pan(-e.delta.x, cx); })
      .child(div().flex_1().min_w(0).h_full().relative()
        .child(v_virtual_list("diff-rows", this.rows.length, height, i => String(i),
          range => this.rows.slice(range.start, range.end).map(row => this.row(row, t, height)))
          .track_scroll(this.scroll).size_full()
          .on_item_click((key, cx) => {
            const row = this.rows[Number(key)];
            if (row?.kind !== "fold") return;
            this.expanded.add(row.id);
            this.layout();
            cx.notify();
          }))
        .child(Scrollbar.vertical("diff-rows").absolute().inset_0()))
      .child(this.ruler(t));
  }

  render(cx) {
    const t = theme(), target = diffTarget(this.space);
    if (!checking()) {
      if (keyOf(target) !== this.key) {
        this.reset(target);
        if (target) { this.load(cx); this.watch(cx); }
      } else if (gitRevision() !== this.revision) this.load(cx);
      this.revision = gitRevision();
    }
    const root = v_flex().id("vscode-diff").size_full().min_h(0).overflow_hidden().bg(t.background).text_color(t.foreground)
      .track_focus(this.handle).on_key_down((e, cx) => this.onKey(e, cx))
      .on_mouse_down("left", () => this.handle.focus())
      .on_size_change((s, cx) => {
        const before = this.sideBySide;
        this.width = s.width / (settings().zoom || 1);
        if (before !== this.sideBySide) this.layout();
        cx.notify();
      });
    if (!target) return root.child(this.message("Pick a file in the Git tab to see its changes.", t));

    const parts = target.path.split("/"), name = parts.pop(), file = this.file, at = this.fileIndex();
    const staged = file?.section === "staged";
    return root
      .child(h_flex().h(36).flex_none().px(12).gap(6).items_center().border_b(1).border_color(t.border).text_size(12.5)
        .child(image(`mods/vscode-sidebar/icons/${fileAppearance(target.path).icon}.svg`).size(15).flex_none())
        .child(div().flex_none().max_w(320).truncate().child(name))
        .child(div().flex_none().text_color(t.muted).child(`(${sectionLabel(file ?? target)})`))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(parts.join("/")))
        .when(Boolean(this.diff?.add), el => el.child(div().flex_none().text_size(11).text_color(t.ansi2).child(`+${this.diff.add}`)))
        .when(Boolean(this.diff?.del), el => el.child(div().flex_none().text_size(11).text_color(t.ansi1).child(`−${this.diff.del}`)))
        .when(isImage(target.path) && this.rows.length > 0, el => el.child(this.textButton("diff-image", this.picture ? "Show diff" : "Show image",
          this.picture ? "Show the text changes" : "Show the picture before and after", this.picture, t, cx => {
            this.picture = !this.picture;
            this.loadPictures(cx);
            cx.notify();
          })))
        .when(MARKDOWN.test(target.path) && this.rows.length > 0, el => el.child(this.textButton("diff-preview", this.preview ? "Show diff" : "Preview",
          this.preview ? "Show the text changes" : "Show the rendered Markdown", this.preview, t, cx => { this.preview = !this.preview; cx.notify(); })))
        .when(this.changes.length > 0 && !this.showsImage && !this.showsMarkdown, el => el
          .child(div().flex_none().pl(6).text_size(11).text_color(t.muted).child(`${this.current + 1}/${this.changes.length}`))
          .child(this.button("diff-prev", "arrow-up", "Previous change (Shift+F7)", t, cx => this.step(-1, cx)))
          .child(this.button("diff-next", "arrow-down", "Next change (F7)", t, cx => this.step(1, cx))))
        .when(this.rows.length > 0 && !this.showsImage && !this.showsMarkdown, el => el.child(this.textButton("diff-full", this.full ? "Show diff" : "Full file",
          this.full ? "Back to the changes" : "Show the whole file", this.full, t, cx => this.toggleFull(cx))))
        .when(!this.full && !this.showsImage && !this.showsMarkdown, el => el
          .child(this.button("diff-fold", "fold", this.fold ? "Show all lines" : "Fold unchanged lines", t, cx => {
            this.fold = !this.fold;
            this.expanded = new Set();
            localStorage.setItem("diff.fold", String(this.fold));
            this.layout();
            this.goTo(Math.max(0, this.current));
            cx.notify();
          }, this.fold)))
        .when(this.showsMarkdown || (!this.full && !this.showsImage), el => el
          .child(this.button("diff-split", this.split ? "split" : "inline", this.split ? (this.showsMarkdown ? "Show the new version only" : "Switch to inline view") : "Switch to side-by-side view", t, cx => {
            this.split = !this.split;
            localStorage.setItem("diff.split", String(this.split));
            this.layout();
            this.goTo(Math.max(0, this.current));
            cx.notify();
          })))
        .when(Boolean(file), el => el.child(this.button("diff-stage", staged ? "unstage" : "stage", staged ? "Unstage file" : "Stage file", t, cx => this.toggleStage(cx))))
        .when(this.files.length > 1, el => el
          .child(div().flex_none().pl(6).text_size(11).text_color(t.muted).child(at < 0 ? `${this.files.length} files` : `File ${at + 1}/${this.files.length}`))
          .child(this.button("diff-prev-file", "prev-file", "Previous file", t, () => this.stepFile(-1)))
          .child(this.button("diff-next-file", "next-file", "Next file", t, () => this.stepFile(1)))))
      .when(Boolean(this.error && this.diff), el => el.child(div().flex_none().px(12).py(4).bg(t.ansi1 + "20").text_size(11).text_color(t.ansi1).child(this.error)))
      .when(Boolean(this.diff?.truncated), el => el.child(div().flex_none().px(12).py(4).text_size(11).text_color(t.dim).child("Large diff: only the first 30,000 lines are shown")))
      .child(this.body(t));
  }
}
