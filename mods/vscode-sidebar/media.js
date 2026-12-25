// Audio and video in Explorer. Herdr has no player of its own: mpv plays, ffmpeg draws the poster, the waveform and
// the moving picture of a video (see reel.js).
import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { appHome, exec, settings } from "herdr";
import { redrawForImage } from "./images.js";
import { Reel } from "./reel.js";

const VIDEO = new Set("mp4 m4v mov mkv webm avi wmv flv f4v mpg mpeg m2v m2ts 3gp 3g2 ogv vob asf rm rmvb mxf divx".split(" "));
const AUDIO = new Set("mp3 m4a m4b aac flac wav wave ogg oga opus wma aiff aif aifc ape wv mka amr ac3 eac3 au caf mp2 mpc tta spx weba".split(" "));
const DATA = "data/vscode-sidebar";
const MOD = "mods/vscode-sidebar";
const STALE = 5000;

/** "video", "audio" or null. .ts and .mts stay TypeScript. */
export function mediaKind(path) {
  const ext = path?.split("/").pop().split(".").slice(1).pop()?.toLowerCase();
  return VIDEO.has(ext) ? "video" : AUDIO.has(ext) ? "audio" : null;
}

const sh = (script, args, options) => exec("sh", ["-c", script, "media", ...args], options);

function clock(seconds) {
  const s = Math.max(0, Math.floor(seconds || 0)), pad = n => String(n).padStart(2, "0");
  return s >= 3600 ? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

function fileSize(bytes) {
  return bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : bytes < 1073741824 ? `${(bytes / 1048576).toFixed(1)} MB` : `${(bytes / 1073741824).toFixed(2)} GB`;
}

// $1 file. Prints which tools exist, the size in bytes, then ffprobe's JSON.
const PROBE = `
for tool in mpv ffmpeg ffprobe; do command -v $tool >/dev/null && printf '%s ' $tool; done; echo
echo $(($(wc -c < "$1")))
command -v ffprobe >/dev/null && ffprobe -v error -of json -show_entries \\
  format=duration:format_tags=title,artist,album:stream=codec_type,codec_name,width,height,avg_frame_rate,sample_rate,channels:stream_disposition=attached_pic:stream_side_data=rotation "$1"
exit 0`;

// $1 file, $2 cache folder, $3 kind of picture, $4 where to seek, $5 color. Prints the picture's name.
const PICTURE = `
mkdir -p "$2" && cd "$2" || exit 1
find . -type f -name '*.media.png' -mtime +7 -exec rm -f {} + 2>/dev/null
stamp=$(stat -c '%Y %s' "$1" 2>/dev/null || stat -f '%m %z' "$1")
name=$(printf '%s\\n' "$1" "$stamp" "$3" "$5" | git hash-object --stdin).media.png
if [ ! -s "$name" ]; then
  tmp=$$.$name; trap 'rm -f "$tmp"' EXIT
  case $3 in
    wave) ffmpeg -nostdin -v error -y -i "$1" -filter_complex "[0:a:0]aresample=8000,aformat=channel_layouts=mono,showwavespic=s=800x160:colors=$5" -frames:v 1 "$tmp" ;;
    *) ffmpeg -nostdin -v error -y -ss "$4" -i "$1" -map 0:v:0 -frames:v 1 -vf "scale='min(960,iw)':-2" "$tmp" ;;
  esac
  [ -s "$tmp" ] && mv "$tmp" "$name"
fi
[ -s "$name" ] && echo "$name"`;

/** One opened file: its facts and pictures, and the mpv that plays it. */
export class MediaPreview {
  constructor(path, name, kind, t, cx) {
    Object.assign(this, { path, name, kind });
    this.info = null;
    this.player = null; // { dir, where: "here" | "window", since }
    this.state = null;
    this.width = 0;
    this.volume = 70;
    this.probe(t, cx);
  }

  probe(t, cx) {
    cx.spawn(async cx => {
      try {
        const r = await sh(PROBE, [this.path], { timeout: 20000 });
        const [tools, bytes, ...json] = r.stdout.split("\n");
        const has = new Set(tools.trim().split(" "));
        const { streams = [], format = {} } = JSON.parse(json.join("\n").trim() || "{}");
        const cover = streams.find(s => s.disposition?.attached_pic), audio = streams.find(s => s.codec_type === "audio");
        const video = streams.find(s => s.codec_type === "video" && s !== cover);
        const turned = Math.abs(Number(video?.side_data_list?.find(d => d.rotation)?.rotation ?? 0)) % 180 === 90;
        const [frames, per] = (video?.avg_frame_rate ?? "0/1").split("/").map(Number);
        this.info = {
          has, audio, cover: Boolean(cover), bytes: +bytes || 0, tags: format.tags ?? {}, duration: Number(format.duration) || 0,
          fps: per ? frames / per : 0,
          video: video && { codec: video.codec_name, width: turned ? video.height : video.width, height: turned ? video.width : video.height },
        };
        // Some containers hold either: a .webm or .mka is what its streams say.
        if (streams.length) this.kind = video && !AUDIO.has(this.path.split(".").pop().toLowerCase()) ? "video" : "audio";
        cx.notify();
        if (!has.has("ffmpeg")) { this.ready = true; return; }
        const draw = async (what, at) => {
          const p = await sh(PICTURE, [this.path, `${appHome()}/${DATA}/images`, what, String(at), t.accent.replace("#", "0x").slice(0, 8)], { timeout: 60000 }).catch(() => null);
          return p?.stdout.trim() ? `${DATA}/images/${p.stdout.trim()}` : null;
        };
        if (this.kind === "video") this.poster = await draw("poster", Math.min(10, this.info.duration / 10));
        else {
          if (cover) { this.poster = await draw("cover", 0); cx.notify(); }
          if (audio) this.wave = await draw("wave", 0);
        }
      } catch (e) {
        this.error = String(e);
      }
      this.ready = true;
      cx.notify();
      if (this.poster || this.wave) await redrawForImage(cx, () => !this.closed);
    });
  }

  close() {
    this.closed = true;
    // A video keeps playing in its own window; background audio ends with its preview.
    this.reel?.close();
    if (this.player?.where === "here") this.quit();
  }

  /** Ends mpv and removes its files once it had time to say so. */
  quit() {
    const { dir } = this.player;
    this.reel?.close();
    sh('printf "quit\n" >> "$1/cmd"; (sleep 5; rm -rf "$1") </dev/null >/dev/null 2>&1 &', [dir]).catch(() => {});
  }

  send(command, player = this.player) {
    if (!player) return;
    player.changed = Date.now();
    sh('printf "%s\\n" "$2" >> "$1/cmd"', [player.dir, command]).catch(() => {});
  }

  play(where, cx, from = 0) {
    // The picture in the sidebar is made by ffmpeg and needs to know the video's shape and length.
    const drawable = this.info?.has.has("ffmpeg") && this.info.video?.width && this.info.duration;
    if (where === "here" && this.kind === "video" && !drawable) where = "window";
    if (this.player) {
      if (this.player.where === where) { this.toggle(cx); return; }
      this.quit();
    }
    this.error = null;
    this.state = null;
    this.reel = null;
    const root = `${appHome()}/${DATA}/player`, dir = `${root}/${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const player = this.player = { dir, where, since: Date.now(), seen: Date.now() };
    const mod = `${appHome()}/${MOD}`;
    const options = [`--script=${mod}/player.lua`, `--script-opts=herdr-dir=${dir},herdr-watch=${where === "here" ? "yes" : "no"}`, `--volume=${this.volume}`];
    const inline = where === "here" && this.kind === "video";
    if (inline) {
      options.push("--pause=yes");
      const name = dir.split("/").pop();
      this.reel = new Reel({
        file: this.path, folder: dir, path: `${DATA}/player/${name}`, video: this.info.video, fps: this.info.fps, duration: this.info.duration,
        player: { send: command => this.send(command, player), ready: () => this.player === player && Boolean(this.state) },
      });
    }
    cx.notify();
    cx.spawn(async cx => {
      try {
        await sh('mkdir -p "$1" && find "$1" -mindepth 1 -maxdepth 1 -type d -mtime +1 -exec rm -rf {} + ; mkdir -p "$2" && touch "$2/beat"', [root, dir]);
        const view = where === "window" ? ["--force-window=yes", `--start=${from.toFixed(2)}`, "--autofit-larger=80%x80%", `--title=${this.name.replaceAll("$", "$$$$")}`] : [this.info?.audio || !inline ? "--no-video" : "--vo=null"];
        await sh('dir=$1; shift; nohup mpv "$@" </dev/null >/dev/null 2>"$dir/error" &',
          [dir, "--no-config", "--no-terminal", "--ytdl=no", "--keep-open=yes", ...options, ...view, "--", this.path]);
      } catch (e) {
        if (this.player === player) { this.player = null; this.error = String(e); }
        cx.notify();
        return;
      }
      if (inline) this.startReel(0, cx);
      while (!this.closed && this.player === player) {
        await cx.sleep(this.state && this.active ? 1000 : 300);
        if (this.reel && this.reel.active !== this.active) this.showReel(cx, (reel, cx) => reel.setActive(this.active, cx));
        await this.poll(player);
        if (this.onEnd) { this.onEnd = false; cx.spawn(cx => this.reel?.hold(undefined, cx)); }
        if (!this.closed) cx.notify();
      }
    });
  }

  startReel(time, cx) { this.showReel(cx, (reel, cx) => reel.start(time, cx)); }

  showReel(cx, work) {
    const { reel, player } = this;
    cx.spawn(async cx => {
      const shown = await work(reel, cx);
      if (shown || this.player !== player || this.closed) return;
      this.play("window", cx, reel.stoppedAt);
      this.error = `Continued in a window: ${reel.error}.`;
      cx.notify();
    });
  }

  /** Whether it plays, or will in a moment. */
  playing() {
    if (!this.player || this.state?.ended) return false;
    return this.reel ? this.reel.wanted : Boolean(this.state) && !this.state.paused;
  }

  async poll(player) {
    const asked = Date.now();
    // Any command makes mpv report at once; the picture needs a fresh time.
    const fresh = this.reel?.running ? 'printf "ignore\\n" >> "$1/cmd"; sleep 0.06; ' : "";
    const r = await sh(`touch "$1/beat" 2>/dev/null; ${fresh}cat "$1/state" 2>/dev/null; exit 0`, [player.dir]).catch(() => null);
    if (this.player !== player || this.closed) return;
    let state = null;
    try { state = JSON.parse(r.stdout); } catch { /* not written yet */ }
    // mpv writes while it plays: silence after that means it was killed, as by a crash.
    if (state && JSON.stringify(state) !== player.text) { player.text = JSON.stringify(state); player.seen = Date.now(); }
    if (!this.state && state && !state.closed) this.state = state;
    const silent = Date.now() - player.seen > STALE;
    if (state?.closed || (silent && !(state?.paused || state?.ended)) || (silent && !(await this.alive(player)))) {
      this.player = null;
      this.reel?.close();
      this.reel = null;
      if (!state && !this.state) this.error = (await sh('cat "$1/error" 2>/dev/null; exit 0', [player.dir]).catch(() => null))?.stdout.trim().split("\n").pop() || "mpv did not start";
      this.state = null;
      return;
    }
    // An answer from before the last command took effect would jump the controls back.
    if (state && asked - (player.changed ?? 0) > 300) {
      if (this.reel && state.ended && this.reel.wanted) this.onEnd = true;
      this.state = state;
      this.volume = Math.round(state.volume);
      if (!state.paused && !state.ended) this.reel?.sync(state.time + 0.03);
    }
  }

  /** Whether an mpv still answers: it takes the command file away. */
  async alive(player) {
    const r = await sh('printf "ignore\\n" >> "$1/cmd"; sleep 0.6; [ ! -e "$1/cmd" ]', [player.dir]).catch(() => null);
    if (r?.code === 0) player.seen = Date.now();
    return r?.code === 0;
  }

  toggle(cx) {
    if (!this.state) return;
    if (this.reel) {
      const { ended, time } = this.state;
      if (this.playing()) cx.spawn(cx => this.reel?.hold(undefined, cx));
      else { this.state = { ...this.state, ended: false, time: ended ? 0 : time }; this.startReel(this.state.time, cx); }
      cx.notify();
      return;
    }
    if (this.state.ended) { this.send("seek 0 absolute"); this.send("set pause no"); this.state = { ...this.state, ended: false, paused: false, time: 0 }; }
    else { this.send("cycle pause"); this.state = { ...this.state, paused: !this.state.paused }; }
    cx.notify();
  }

  seek(seconds, cx) {
    if (!this.state) return;
    const time = Math.max(0, Math.min(this.length(), seconds));
    if (this.reel) {
      if (this.playing()) this.startReel(time, cx);
      else cx.spawn(cx => this.reel?.hold(time, cx));
    } else this.send(`seek ${time.toFixed(2)} absolute`);
    if (this.player) this.player.changed = Date.now();
    this.state = { ...this.state, time, ended: false };
    cx.notify();
  }

  setVolume(volume, cx) {
    this.volume = Math.max(0, Math.min(100, volume));
    this.send(`set volume ${this.volume}`);
    if (this.state) this.state = { ...this.state, volume: this.volume };
    cx.notify();
  }

  length() { return this.state?.duration || this.info?.duration || 0; }

  button(id, icon, tip, t, onClick, big = false) {
    return div().id(id).size(big ? 34 : 26).flex_none().flex().items_center().justify_center().rounded(big ? 17 : 5).cursor_pointer()
      .bg(big ? t.accent : t.foreground + "10").text_color(big ? t.accent_foreground : t.foreground)
      .hover(s => s.bg(big ? t.accent + "d8" : t.foreground + "20")).tooltip(tip)
      .on_click((_e, cx) => onClick(cx))
      .child(svg(`${MOD}/icons/ui-${icon}.svg`).size(big ? 16 : 13));
  }

  wideButton(id, icon, label, primary, t, onClick) {
    return h_flex().id(id).h(28).px(10).gap(6).items_center().justify_center().rounded(4).cursor_pointer().text_size(12)
      .bg(primary ? t.accent : t.foreground + "12").text_color(primary ? t.accent_foreground : t.foreground)
      .hover(s => s.bg(primary ? t.accent + "d8" : t.foreground + "20"))
      .on_click((_e, cx) => onClick(cx))
      .child(svg(`${MOD}/icons/ui-${icon}.svg`).size(12)).child(label);
  }

  /** The waveform (or a plain bar) with what has been played. A press seeks. */
  timeline(t) {
    const height = this.wave ? 72 : 16, part = this.length() ? Math.min(1, (this.state?.time ?? 0) / this.length()) : 0, at = Math.round(part * this.width);
    return div().id("media-timeline").w_full().h(height).flex_none().relative().overflow_hidden().rounded(4)
      .when(Boolean(this.state), el => el.cursor_pointer())
      .on_size_change((s, cx) => { this.width = s.width / (settings().zoom || 1); cx.notify(); })
      .on_mouse_down("left", (e, cx) => {
        if (e.local_position && e.bounds?.width) this.seek(e.local_position.x / e.bounds.width * this.length(), cx);
      })
      .when(Boolean(this.wave), el => el.bg(t.foreground + "08").child(image(this.wave).absolute().left(0).top(0).w(Math.max(1, this.width)).h(height)))
      .when(!this.wave, el => el.child(div().absolute().left(0).top(6).w_full().h(4).rounded(2).bg(t.foreground + "20")))
      .when(at > 0, el => el
        .child(div().absolute().left(0).top(this.wave ? 0 : 6).w(at).h(this.wave ? height : 4).bg(this.wave ? t.accent + "30" : t.accent))
        .child(div().absolute().left(Math.max(0, at - 1)).top(0).w(2).h(height).bg(t.foreground)));
  }

  render(t) {
    const { info, state, player } = this, video = this.kind === "video";
    this.active = window.is_window_active();
    const canPlay = info?.has.has("mpv"), tags = info?.tags ?? {}, tag = name => tags[name] ?? tags[name.toUpperCase()];
    const title = (!video && tag("title")) || this.name, by = !video && [tag("artist"), tag("album")].filter(Boolean).join(" · ");
    const facts = info && [
      info.video && `${info.video.width} × ${info.video.height}`, info.duration > 0 && clock(info.duration),
      info.fps > 0 && video && `${Math.round(info.fps * 100) / 100} fps`, info.video?.codec, info.audio?.codec_name, info.bytes > 0 && fileSize(info.bytes),
    ].filter(Boolean).join(" · ");
    const start = cx => this.play(player?.where ?? "here", cx);
    // A tall video gets a taller box, within reason.
    const shape = video && info?.video ? info.video.height / info.video.width : 0.5625, wide = this.width || 330;
    const poster = video ? Math.round(Math.max(120, Math.min(420, wide * shape))) : 160;
    const picture = [Math.round(Math.min(wide, poster / shape)), Math.round(Math.min(poster, wide * shape))];

    return v_flex().id("media-preview").flex_1().min_h(0).overflow_y_scrollbar().p(12).gap(10)
      .when(video || Boolean(this.poster), el => el.child(div().id("media-poster").w_full().h(poster).flex_none().flex().items_center().justify_center().rounded(6).overflow_hidden().bg(video ? "#000000" : t.foreground + "08")
        .when(video && canPlay && player?.where !== "window", el => el.cursor_pointer().on_click((_e, cx) => start(cx)))
        .child(this.reel?.current ? this.reel.render(...picture) : this.poster ? image(this.poster).w_full().h(poster) : div().text_size(12).text_color(t.dim).child(info && (this.ready || !info.has.has("ffmpeg")) ? "No picture" : "Loading…"))))
      .child(v_flex().gap(2)
        .child(div().w_full().truncate().text_size(13).font_semibold().child(title))
        .when(Boolean(by), el => el.child(div().w_full().truncate().text_size(12).text_color(t.muted).child(by)))
        .child(div().text_size(11).text_color(t.dim).child(facts || (this.ready ? "" : "Reading file…"))))
      .when(Boolean(canPlay), el => el
        .child(this.timeline(t))
        .child(h_flex().justify_between().text_size(11).text_color(t.muted).child(clock(state?.time)).child(clock(this.length())))
        .child(h_flex().gap(8).items_center().justify_center()
          .child(this.button("media-back", "rewind", "Back 10 seconds", t, cx => this.seek((this.state?.time ?? 0) - 10, cx)))
          .child(this.button("media-play", this.playing() ? "pause" : "play", this.playing() ? "Pause" : "Play", t, start, true))
          .child(this.button("media-forward", "forward", "Forward 10 seconds", t, cx => this.seek((this.state?.time ?? 0) + 10, cx)))
          .when(Boolean(player), el => el.child(this.button("media-stop", "stop", "Stop", t, () => this.quit()))))
        .child(h_flex().gap(6).items_center().justify_center().text_size(11).text_color(t.muted)
          .child(svg(`${MOD}/icons/ui-volume.svg`).size(13))
          .child(this.button("media-quieter", "unstage", "Quieter", t, cx => this.setVolume(this.volume - 10, cx)))
          .child(div().w(36).text_center().child(`${this.volume}%`))
          .child(this.button("media-louder", "stage", "Louder", t, cx => this.setVolume(this.volume + 10, cx)))))
      .when(Boolean(info) && !canPlay, el => el.child(div().text_size(12).text_color(t.muted).child("Install mpv to play this file here.")))
      .when(video && canPlay, el => el.child(this.wideButton("media-window", "split", "Play in window (full quality)", false, t, cx => this.play("window", cx))))
      .child(this.wideButton("media-external", "open-file", "Open with default app", false, t, () => {
        sh('if command -v xdg-open >/dev/null; then nohup xdg-open "$1" >/dev/null 2>&1 </dev/null & else open "$1"; fi', [this.path]).catch(() => {});
      }))
      .when(Boolean(this.error), el => el.child(div().text_size(11).text_color(t.ansi1).child(this.error)));
  }
}
