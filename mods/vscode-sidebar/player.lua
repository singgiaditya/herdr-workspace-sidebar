-- Runs inside mpv. The sidebar talks to it through files in one folder:
-- "cmd" (mpv commands, one a line), "state" (JSON, written here) and "beat" (touched while the sidebar lives).
local utils = require "mp.utils"
local dir = mp.get_opt("herdr-dir")
local last

local function write(state)
  local text = utils.format_json(state)
  if text == last then return end
  local file = io.open(dir .. "/state.tmp", "w")
  if not file then return end
  file:write(text)
  file:close()
  os.rename(dir .. "/state.tmp", dir .. "/state")
  last = text
end

local function report()
  write({
    time = mp.get_property_number("time-pos") or 0,
    duration = mp.get_property_number("duration") or 0,
    paused = mp.get_property_bool("pause") or false,
    ended = mp.get_property_bool("eof-reached") or false,
    volume = mp.get_property_number("volume") or 0,
  })
end

mp.add_periodic_timer(0.03, function()
  -- Renamed first, so a command added meanwhile starts a new file.
  if os.rename(dir .. "/cmd", dir .. "/cmd.now") then
    for line in io.lines(dir .. "/cmd.now") do mp.command(line) end
    os.remove(dir .. "/cmd.now")
    report()
  end
end)
mp.add_periodic_timer(0.5, report)

-- Background audio must not outlive the sidebar that controls it.
if mp.get_opt("herdr-watch") == "yes" then
  mp.add_periodic_timer(3, function()
    local beat = utils.file_info(dir .. "/beat")
    if not beat or os.time() - beat.mtime > 15 then mp.command("quit") end
  end)
end

mp.register_event("shutdown", function() write({ closed = true }) end)
