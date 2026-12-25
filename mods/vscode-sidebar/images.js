// Pictures for Explorer and the diff tab. Herdr only draws files from its own folder,
// so each one is copied (and converted when Herdr can't decode it) into this mod's data folder.
import { appHome, exec } from "herdr";

const CACHE = "data/vscode-sidebar/images";
const MAX_BYTES = 50 * 1024 * 1024;

const NATIVE = new Set("png apng jpg jpeg jpe jfif webp gif svg bmp dib tif tiff ico cur pbm pgm ppm pnm dds exr hdr".split(" "));
// Herdr draws the common kinds of these; a converter handles the rest, so use one when there is one.
const EITHER = new Set("ico cur tif tiff dds exr hdr".split(" "));
const CONVERTED = new Set((
  "avif avifs heic heif hif jxl jp2 j2k j2c jpc jpf jpx jpm psd psb tga icb vda vst qoi xcf icns pcx dcx xpm xbm sgi rgb rgba bw ras sun " +
  "fits fts dpx cin pam pfm jng mng wbmp dng cr2 cr3 crw nef nrw arw srf sr2 orf rw2 raf pef srw x3f erf kdc dcr mrw 3fr"
).split(" "));
// These are usually text, where the diff says more than the picture.
const TEXT = new Set(["svg", "xpm", "xbm", "pbm", "pgm", "ppm", "pnm"]);

const extension = path => path.split("/").pop().split(".").slice(1).pop()?.toLowerCase() ?? "";

export function isImage(path) {
  const ext = extension(path);
  return NATIVE.has(ext) || CONVERTED.has(ext);
}

export const isTextImage = path => TEXT.has(extension(path));

// $1 folder, $2 extension, $3 "must" or "may" convert, or "", $4 size limit, then the command that writes the image.
// The name is the content's hash: Herdr caches pictures by path. Prints: name, bytes, description.
const SCRIPT = `
dir=$1 ext=$2 convert=$3 limit=$4; shift 4
mkdir -p "$dir" && tmp=$(mktemp -d "$dir/tmp.XXXXXX") || exit 1
trap 'rm -rf "$tmp"' EXIT
find "$dir" -type f -mtime +7 -exec rm -f {} + 2>/dev/null
"$@" > "$tmp/raw.$ext" || exit 1
bytes=$(($(wc -c < "$tmp/raw.$ext")))
[ "$bytes" -gt 0 ] || { echo "This version is empty" >&2; exit 1; }
[ "$bytes" -le "$limit" ] || { echo "Image is too large to preview" >&2; exit 1; }
name=$(git hash-object --no-filters "$tmp/raw.$ext") || exit 1
if [ -n "$convert" ]; then
  in=$tmp/raw.$ext out=$tmp/out.png page=0
  if [ ! -s "$dir/$name.png" ]; then
    # Icons hold several sizes: take the largest.
    case $ext in ico|cur) page=$(magick identify -format '%w %s\\n' "$in" 2>/dev/null | sort -rn | head -n 1 | cut -d ' ' -f 2) ;; esac
    page=\${page:-0}
    { command -v magick >/dev/null && magick "$in[$page]" "$out"; } >/dev/null 2>&1 ||
    { command -v convert >/dev/null && convert "$in[$page]" "$out"; } >/dev/null 2>&1 ||
    { command -v sips >/dev/null && sips -s format png "$in" --out "$out"; } >/dev/null 2>&1 ||
    { command -v ffmpeg >/dev/null && ffmpeg -nostdin -v error -y -i "$in" -frames:v 1 "$out"; } >/dev/null 2>&1
    [ -s "$out" ] || [ "$convert" = may ] || { echo "Can't convert .$ext for preview. Installing ImageMagick with $ext support may help." >&2; exit 1; }
    [ ! -s "$out" ] || mv "$out" "$dir/$name.png"
  fi
fi
if [ -n "$convert" ] && [ -s "$dir/$name.png" ]; then
  name=$name.png
else
  name=$name.$ext
  [ -s "$dir/$name" ] || mv "$tmp/raw.$ext" "$dir/$name"
fi
printf '%s\\n%s\\n' "$name" "$bytes"
file -b "$dir/$name" 2>/dev/null || true
`;

function dimensions(description) {
  const tiff = /width=(\d+), height=(\d+)|height=(\d+),.*?width=(\d+)/.exec(description);
  if (tiff) return { width: +(tiff[1] ?? tiff[4]), height: +(tiff[2] ?? tiff[3]) };
  // The last pair: a JPEG lists its density before its size.
  const pair = [...description.matchAll(/(\d+) ?x ?(\d+)/g)].pop();
  return pair && +pair[1] && +pair[2] ? { width: +pair[1], height: +pair[2] } : {};
}

async function loadVersion(command, path, on) {
  const ext = extension(path);
  const source = on ? ["hc", "exec", "--on", on, ...command] : command;
  try {
    const r = await exec("sh", ["-c", SCRIPT, "image", `${appHome()}/${CACHE}`, ext, EITHER.has(ext) ? "may" : NATIVE.has(ext) ? "" : "must", String(MAX_BYTES), ...source], { timeout: 60000 });
    if (r.code !== 0) return { error: r.stderr.trim() || "Cannot read this version" };
    const [name, bytes, ...description] = r.stdout.split("\n");
    // Vector sizes are only a hint: let those fill the view.
    return { src: `${CACHE}/${name}`, bytes: +bytes, ...(ext === "svg" ? {} : dimensions(description.join(" "))) };
  } catch (e) {
    return { error: String(e) };
  }
}

/** An image file as it is on disk: {src, bytes, width?, height?} or {error}. */
export const loadImageFile = (path, on) => loadVersion(["cat", path], path, on);

/** Herdr decodes pictures in the background and may not draw again once done: ask a few times after showing one. */
export async function redrawForImage(cx, shown) {
  for (const wait of [80, 200, 500, 1200]) {
    await cx.sleep(wait);
    if (!shown()) return;
    cx.notify();
  }
}

/** How large to draw an image in a box, never enlarged, and its facts as text. */
export function fitImage(picture, box) {
  const { width, height, bytes } = picture ?? {};
  const scale = width ? Math.min(1, box.width / width, box.height / height) : 1;
  const size = bytes === undefined ? "" : bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1048576).toFixed(1)} MB`;
  return {
    width: width ? width * scale : box.width,
    height: width ? height * scale : box.height,
    facts: [width ? `${width} × ${height}` : "", size, scale < 1 ? `${Math.round(scale * 100)}%` : ""].filter(Boolean).join(" · "),
  };
}

/** {before, after}: each {src, bytes, width?, height?}, {error}, or null when that side doesn't exist. */
export async function loadImages(repo, file, on) {
  // --filters turns Git LFS pointers back into pictures.
  const blob = rev => ["git", "-C", repo, "cat-file", "--filters", `${rev}:${file.path}`];
  const fresh = file.letter === "U" || file.letter === "A", gone = file.letter === "D";
  const [before, after] = await Promise.all([
    fresh ? null : loadVersion(blob(file.section === "changes" ? "" : "HEAD"), file.path, on),
    gone ? null : loadVersion(file.section === "staged" ? blob("") : ["cat", `${repo}/${file.path}`], file.path, on),
  ]);
  return { before, after };
}
