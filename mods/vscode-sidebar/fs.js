import { exec } from "herdr";

const PER_FOLDER = 500;
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function isWindowsPath(path) {
  return /^[A-Za-z]:[\\/]/.test(path || "") || /^\\\\/.test(path || "");
}

export function normPath(path) {
  return (path || "").replace(/\\/g, "/").replace(/\/+$/, "");
}

export function joinFsPath(root, rel) {
  if (!rel) return root || "";
  if (isWindowsPath(root)) {
    const cleanRoot = root.replace(/[\\/]+$/, "");
    const cleanRel = rel.replace(/\//g, "\\").replace(/^\\+/, "");
    return `${cleanRoot}\\${cleanRel}`;
  }
  const cleanRoot = (root || "").replace(/\/+$/, "");
  const cleanRel = rel.replace(/^\/+/, "");
  return `${cleanRoot}/${cleanRel}`;
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function psRun(script, on) {
  const full = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ErrorActionPreference = 'Stop'; " + script;
  return exec("powershell", ["-NoProfile", "-Command", full], { on });
}

function utf8ToBase64(str) {
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(++i);
      code = 0x10000 + (((code - 0xd800) << 10) | (next - 0xdc00));
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const n = (a << 16) | (b << 8) | c;
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? B64[n & 63] : "=";
  }
  return out;
}

export async function listDirectory(path, on) {
  if (isWindowsPath(path)) {
    const script =
      `$p = ${psQuote(path)}; ` +
      `if (-not (Test-Path -LiteralPath $p -PathType Container)) { throw 'Folder not found' }; ` +
      `$items = @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object { $_.Name -ne '.git' } | Select-Object -First ${PER_FOLDER + 1} | ForEach-Object { @{ name = $_.Name; dir = [bool]($_.PSIsContainer -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)) } }); ` +
      `$items | ConvertTo-Json -Compress`;
    const r = await psRun(script, on);
    if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
    const raw = r.stdout.trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.filter(x => x && typeof x.name === "string").slice(0, PER_FOLDER);
  }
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
  if (isWindowsPath(root)) {
    const script =
      `$root = (${psQuote(root)}).TrimEnd('\\', '/'); $q = ${psQuote(q)}; ` +
      `$skip = @('.git','node_modules','.cache','target','dist'); ` +
      `$out = New-Object System.Collections.Generic.List[string]; ` +
      `if (Get-Command rg -ErrorAction SilentlyContinue) { ` +
      `  & rg --files --hidden --glob '!.git' --glob '!node_modules' --glob '!.cache' --glob '!target' --glob '!dist' $root 2>$null | ForEach-Object { ` +
      `    $rel = ($_ -replace '\\\\','/'); $base = ($root -replace '\\\\','/') + '/'; ` +
      `    if ($rel.StartsWith($base, [StringComparison]::OrdinalIgnoreCase)) { $rel = $rel.Substring($base.Length) }; ` +
      `    if ($rel.IndexOf($q, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $out.Add($rel); if ($out.Count -ge 200) { break } } ` +
      `  } ` +
      `} else { ` +
      `  $stack = New-Object System.Collections.Generic.Stack[object]; $stack.Push(@{ p = $root; d = 0 }); ` +
      `  while ($stack.Count -gt 0 -and $out.Count -lt 200) { ` +
      `    $cur = $stack.Pop(); ` +
      `    foreach ($item in (Get-ChildItem -LiteralPath $cur.p -Force -ErrorAction SilentlyContinue)) { ` +
      `      if ($item.PSIsContainer) { ` +
      `        if ($cur.d -lt 6 -and $skip -notcontains $item.Name -and -not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { $stack.Push(@{ p = $item.FullName; d = $cur.d + 1 }) } ` +
      `      } else { ` +
      `        $rel = $item.FullName.Substring($root.Length).TrimStart('\\', '/') -replace '\\\\','/'; ` +
      `        if ($rel.IndexOf($q, [StringComparison]::OrdinalIgnoreCase) -ge 0) { $out.Add($rel); if ($out.Count -ge 200) { break } } ` +
      `      } ` +
      `    } ` +
      `  } ` +
      `}; ` +
      `$out -join "\`n"`;
    const r = await psRun(script, on);
    if (r.code !== 0 && !r.stdout) return [];
    return r.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  }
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
  if (isWindowsPath(path)) {
    const script =
      `$p = ${psQuote(path)}; $dir = Split-Path -Parent $p; ` +
      `if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }; ` +
      `if (Test-Path -LiteralPath $p) { throw 'Already exists' }; ` +
      `New-Item -ItemType File -Path $p | Out-Null`;
    const r = await psRun(script, on);
    if (r.code !== 0) throw new Error(r.stderr || "Failed to create file (already exists?)");
    return;
  }
  const script = 'mkdir -p "$(dirname "$1")" && [ ! -e "$1" ] && : > "$1"';
  const r = await exec("sh", ["-c", script, "mkfile", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to create file (already exists?)");
}

export async function createFolder(path, on) {
  if (isWindowsPath(path)) {
    const r = await psRun(`New-Item -ItemType Directory -Path ${psQuote(path)} -Force | Out-Null`, on);
    if (r.code !== 0) throw new Error(r.stderr || "Failed to create folder");
    return;
  }
  const r = await exec("sh", ["-c", 'mkdir -p "$1"', "mkdir", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to create folder");
}

export async function renamePath(oldPath, newPath, on) {
  if (isWindowsPath(oldPath) || isWindowsPath(newPath)) {
    const script =
      `$old = ${psQuote(oldPath)}; $new = ${psQuote(newPath)}; ` +
      `if (Test-Path -LiteralPath $new) { throw 'Target already exists' }; ` +
      `Move-Item -LiteralPath $old -Destination $new`;
    const r = await psRun(script, on);
    if (r.code !== 0) throw new Error(r.stderr || "Failed to rename (target may already exist)");
    return;
  }
  const script = '[ ! -e "$2" ] && mv "$1" "$2"';
  const r = await exec("sh", ["-c", script, "rename", oldPath, newPath], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to rename (target may already exist)");
}

export async function copyPath(srcPath, destDir, on) {
  if (isWindowsPath(srcPath) || isWindowsPath(destDir)) {
    const script =
      `$src = ${psQuote(srcPath)}; $destDir = ${psQuote(destDir)}; ` +
      `$base = Split-Path -Leaf $src; $target = Join-Path $destDir $base; ` +
      `if (Test-Path -LiteralPath $target) { $i = 1; while (Test-Path -LiteralPath (Join-Path $destDir "$base-copy$i")) { $i++ }; $target = Join-Path $destDir "$base-copy$i" }; ` +
      `Copy-Item -LiteralPath $src -Destination $target -Recurse -Force`;
    const r = await psRun(script, on);
    if (r.code !== 0) throw new Error(r.stderr || "Failed to copy");
    return;
  }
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
  if (isWindowsPath(srcPath) || isWindowsPath(destDir)) {
    const script =
      `$src = ${psQuote(srcPath)}; $destDir = ${psQuote(destDir)}; ` +
      `$base = Split-Path -Leaf $src; $target = Join-Path $destDir $base; ` +
      `if (Test-Path -LiteralPath $target) { throw 'Target already exists' }; ` +
      `Move-Item -LiteralPath $src -Destination $target`;
    const r = await psRun(script, on);
    if (r.code !== 0) throw new Error(r.stderr || "Failed to move (target may already exist)");
    return;
  }
  const script =
    'src="$1"; dest_dir="$2"; base="${src##*/}"; target="$dest_dir/$base"; ' +
    '[ ! -e "$target" ] && mv "$1" "$target"';
  const r = await exec("sh", ["-c", script, "move", srcPath, destDir], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to move (target may already exist)");
}

export async function deletePath(path, on) {
  if (!path || path === "/" || /^[A-Za-z]:[\\/]?$/.test(path)) {
    throw new Error("Refusing to delete root");
  }
  if (isWindowsPath(path)) {
    const r = await psRun(`Remove-Item -LiteralPath ${psQuote(path)} -Recurse -Force`, on);
    if (r.code !== 0) throw new Error(r.stderr || "Failed to delete");
    return;
  }
  const r = await exec("sh", ["-c", 'rm -rf -- "$1"', "rm", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Failed to delete");
}

export async function saveFileContent(path, content, on) {
  if (isWindowsPath(path)) {
    const b64 = utf8ToBase64(content);
    const script = `[System.IO.File]::WriteAllBytes(${psQuote(path)}, [Convert]::FromBase64String(${psQuote(b64)}))`;
    const r = await psRun(script, on);
    if (r.code !== 0) throw new Error(r.stderr || "Failed to save file");
    return;
  }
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
