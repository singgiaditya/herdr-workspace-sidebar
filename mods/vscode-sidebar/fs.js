import { exec } from "herdr";

const PER_FOLDER = 500;

export async function listDirectory(path, on) {
  const script =
    'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do ' +
    '[ -e "$p" ] || [ -L "$p" ] || continue; ' +
    'name=${p##*/}; [ "$name" = .git ] && continue; ' +
    'if [ -d "$p" ] && [ ! -L "$p" ]; then kind=d; else kind=f; fi; ' +
    'printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; ' +
    'done; test -d "$1"';
  const r = await exec("sh", ["-c", script, "files", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0");
  const out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  }
  return out.slice(0, PER_FOLDER);
}

export async function searchFiles(root, query, on) {
  const q = (query || "").trim();
  const script =
    'root="$1"; q="$2"; ' +
    'if command -v rg >/dev/null 2>&1; then ' +
    '  rg --files --hidden --glob "!.git" --glob "!node_modules" --glob "!.cache" --glob "!target" --glob "!dist" "$root" 2>/dev/null | ' +
    '  sed "s|^$root/||" | grep -iF -- "$q" | head -n 200; ' +
    'else ' +
    '  find "$root" -maxdepth 6 \\( -name .git -o -name node_modules -o -name .cache -o -name target -o -name dist \\) -prune -o -type f -print 2>/dev/null | ' +
    '  sed "s|^$root/||" | grep -iF -- "$q" | head -n 200; ' +
    'fi';
  const r = await exec("sh", ["-c", script, "search", root, q], { on });
  if (r.code !== 0 && !r.stdout) return [];
  return r.stdout.split("\n").map(s => s.trim()).filter(Boolean);
}

export async function createFile(path, on) {
  const script = 'mkdir -p "$(dirname "$1")" && [ ! -e "$1" ] && : > "$1"';
  const r = await exec("sh", ["-c", script, "mkfile", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to create file (already exists?)");
}

export async function createFolder(path, on) {
  const r = await exec("sh", ["-c", 'mkdir -p "$1"', "mkdir", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to create folder");
}

export async function renamePath(oldPath, newPath, on) {
  const script = '[ ! -e "$2" ] && mv "$1" "$2"';
  const r = await exec("sh", ["-c", script, "rename", oldPath, newPath], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to rename (target may already exist)");
}

export async function copyPath(srcPath, destDir, on) {
  const script =
    'src="$1"; dest_dir="$2"; base="${src##*/}"; target="$dest_dir/$base"; ' +
    'if [ -e "$target" ]; then ' +
    '  i=1; while [ -e "$dest_dir/${base}-copy$i" ]; do i=$((i+1)); done; ' +
    '  target="$dest_dir/${base}-copy$i"; ' +
    'fi; ' +
    'cp -a "$src" "$target"';
  const r = await exec("sh", ["-c", script, "copy", srcPath, destDir], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to copy");
}

export async function movePath(srcPath, destDir, on) {
  const script =
    'src="$1"; dest_dir="$2"; base="${src##*/}"; target="$dest_dir/$base"; ' +
    '[ ! -e "$target" ] && mv "$src" "$target"';
  const r = await exec("sh", ["-c", script, "move", srcPath, destDir], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to move (target may already exist)");
}

export async function deletePath(path, on) {
  if (!path || path === "/") throw new Error("Refusing to delete root");
  const r = await exec("sh", ["-c", 'rm -rf -- "$1"', "rm", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to delete");
}

export async function saveFileContent(path, content, on) {
  const r = await exec("sh", ["-c", 'printf "%s" "$2" > "$1"', "save", path, content], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to save file");
}

export async function copyTextToClipboard(text) {
  const script =
    'if command -v wl-copy >/dev/null 2>&1; then printf "%s" "$1" | wl-copy; ' +
    'elif command -v xclip >/dev/null 2>&1; then printf "%s" "$1" | xclip -selection clipboard; ' +
    'elif command -v xsel >/dev/null 2>&1; then printf "%s" "$1" | xsel --clipboard --input; ' +
    'fi';
  await exec("sh", ["-c", script, "clip", text]).catch(() => null);
}
