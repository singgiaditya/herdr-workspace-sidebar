// Video inside the sidebar. Herdr can't play video, but it animates WebP smoothly by itself: ffmpeg turns
// the next few seconds into a small animation while the current ones play, and mpv plays the sound and keeps time.
import { div, image } from "gpui-kit";
import { exec } from "herdr";

const FIRST = 2; // seconds: short, so playing starts soon
const LENGTH = 3; // Herdr keeps every frame of a piece decoded, so longer pieces cost more memory
const SPARE = 0.6; // extra frames, for a piece that is replaced a little late
const PIXELS = 480 * 270;
const AHEAD = 1; // seconds before its turn that a piece is loaded; until then it is only a file
const DECODE = 250; // ms Herdr gets to decode a piece before it shows

// Herdr keeps something of every picture it has shown until it quits, even once the file is gone, and shows the
// old content if a name is used again. Measured: about 1.5 times the file and 0.4 MB. So playing here has a limit.
const LIMIT = 100e6;
let kept = 0;

export class Reel {
  /** `player`: {send(command), ready()}; `folder` is the absolute form of `path`, which image() takes. */
  constructor({ file, folder, path, video, fps, duration, player }) {
    Object.assign(this, { file, folder, path, duration, player });
    const scale = Math.min(1, Math.sqrt(PIXELS / (video.width * video.height)));
    this.size = [video.width, video.height].map(n => Math.max(2, Math.round(n * scale / 2) * 2));
    this.fps = Math.min(30, fps || 24);
    this.count = 0;
    this.run = 0; // each start, pause and seek outdates the work before it
    this.wanted = false; // playing, or about to
    this.active = true;
    this.current = null;
    this.next = null;
  }

  clock() { return (Date.now() - this.base) / 1000; }

  /** mpv's own time, to stay with the sound. Shows from the next piece on. */
  sync(time) {
    if (this.running && Math.abs(time - this.clock()) > 0.05) this.base = Date.now() - time * 1000;
  }

  /** One ffmpeg at a time: work that a newer seek outdated is skipped, or its file removed. */
  async encode(run, start, length) {
    const before = this.busy;
    let done;
    this.busy = new Promise(resolve => { done = resolve; });
    try {
      await before;
      if (run !== this.run) return null;
      const piece = await this.convert(start, length);
      if (piece && run !== this.run) { this.drop(piece); return null; }
      return piece;
    } finally { done(); }
  }

  drop(piece) {
    if (piece) exec("rm", ["-f", `${this.folder}/${piece.name}`]).catch(() => {});
  }

  prepare(piece) {
    this.drop(this.next);
    this.next = piece;
    kept += piece.bytes * 1.5 + 4e5;
  }

  async convert(start, length) {
    const still = length === 0, name = `${++this.count}.webp`, [width, height] = this.size;
    const r = await exec("ffmpeg", [
      "-nostdin", "-v", "error", "-y", "-ss", start.toFixed(3), ...(still ? [] : ["-t", String(length + SPARE)]), "-i", this.file,
      "-map", "0:v:0", "-an", "-sn", "-vf", `${still ? "" : `fps=${this.fps},`}scale=${width}:${height}`, ...(still ? ["-frames:v", "1"] : []),
      "-c:v", "libwebp_anim", "-compression_level", "0", "-quality", "65", `${this.folder}/${name}`,
    ], { timeout: 60000 }).catch(e => ({ code: 1, stderr: String(e) }));
    if (r.code !== 0) { this.error = r.stderr.trim().split("\n").pop() || "ffmpeg failed"; return null; }
    const size = await exec("wc", ["-c", `${this.folder}/${name}`]).catch(() => null);
    return { src: `${this.path}/${name}`, name, start, length, bytes: parseInt(size?.stdout, 10) || 1e6 };
  }

  show(piece) {
    const old = this.current;
    this.current = piece;
    this.next = null;
    this.drop(old);
  }

  full() {
    if (kept < LIMIT) return false;
    this.error = "playing here has used its share of memory until Herdr restarts";
    return true;
  }

  /** Plays from `time`. Resolves false if the video can't be shown, or not any further. */
  async start(time, cx) {
    if (this.full()) { this.stoppedAt = time; return false; }
    const run = ++this.run, stale = () => run !== this.run;
    this.wanted = true;
    this.running = false;
    this.player.send("set pause yes");
    this.player.send(`seek ${time.toFixed(3)} absolute+exact`);
    let piece = await this.encode(run, time, FIRST);
    if (stale()) return true;
    if (!piece) { this.wanted = false; return false; }
    this.prepare(piece);
    cx.notify();
    await cx.sleep(DECODE);
    for (let i = 0; i < 60 && !stale() && !this.player.ready(); i++) await cx.sleep(50);
    if (stale()) return true;
    this.player.send("set pause no");
    await cx.sleep(40); // the command's way to mpv
    if (stale()) return true;
    this.base = Date.now() - time * 1000;
    this.running = true;
    this.show(piece);
    cx.notify();
    return this.follow(time + FIRST, cx);
  }

  /** Shows the piece starting at `at` once it is due, then those after it. Resolves like start(). */
  async follow(at, cx) {
    const run = this.run, stale = () => run !== this.run;
    for (;; at += LENGTH) {
      if (at >= this.duration - 0.05) return true;
      const piece = await this.encode(run, at, LENGTH);
      if (stale()) return true;
      if (!piece || this.full()) { this.drop(piece); this.stoppedAt = this.clock(); return false; }
      for (let left; (left = at - AHEAD - this.clock()) > 0;) {
        await cx.sleep(Math.max(1, Math.min(200, left * 1000)));
        if (stale()) { this.drop(piece); return true; }
      }
      this.prepare(piece);
      cx.notify();
      // Too slow for this video: stop the sound and carry on from here once ready.
      if (at - this.clock() < DECODE / 2000) return this.start(this.clock(), cx);
      for (let left; (left = at - this.clock()) > 0.004;) {
        await cx.sleep(Math.max(1, Math.min(200, left * 1000)));
        if (stale()) return true;
      }
      this.show(piece);
      cx.notify();
    }
  }

  /** Herdr freezes animations while its window is in the background: only the sound goes on, the picture catches up later. */
  async setActive(active, cx) {
    if (active === this.active) return true;
    this.active = active;
    if (!this.running) return true;
    this.run++;
    return active ? this.follow(this.clock() + 0.7, cx) : true;
  }

  /** Stops at `time` (default: where it is) on a still picture. */
  async hold(time, cx) {
    const run = ++this.run, seek = time !== undefined;
    time ??= this.running ? this.clock() : this.current?.start ?? 0;
    this.wanted = false;
    this.running = false;
    this.player.send("set pause yes");
    if (seek) this.player.send(`seek ${time.toFixed(3)} absolute+exact`);
    const still = await this.encode(run, Math.max(0, Math.min(time, this.duration - 0.2)), 0);
    if (run !== this.run || !still) return;
    this.prepare(still);
    cx.notify();
    await cx.sleep(80);
    if (run !== this.run) return;
    this.show(still);
    cx.notify();
  }

  close() { this.run++; this.running = this.wanted = false; }

  render(width, height) {
    // A fresh id starts an animation at its first frame. The next piece is drawn unseen so it is decoded in time.
    return div().relative().w(width).h(height)
      .child(div().id(`reel-${this.current?.name}`).absolute().left(0).top(0).child(image(this.current.src).w(width).h(height)))
      .when(Boolean(this.next), el => el.child(div().id(`reel-next-${this.next.name}`).absolute().left(0).top(0).opacity(0).child(image(this.next.src).w(1).h(1))));
  }
}
