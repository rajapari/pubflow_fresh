-- PubFlow LaTeX sandbox, Lua side (W20). Loaded by texjail.py before the
-- author's file, as the compile's own user. LuaLaTeX cannot run with
-- --safer (luaotfload refuses it), so this keeps Lua's file access to the
-- TeX and font trees and the job's own folder, and removes what would get
-- around that (changing folder, making links, loading native libraries,
-- reaching the original functions through debug).
local job = assert(PUBFLOW_JOB_ROOT, 'job root not set')
PUBFLOW_JOB_ROOT = nil
local allow = { job .. '/', '/usr/share/', '/usr/local/share/', '/var/lib/texmf/', '/opt/texmf-var/',
                '/etc/texmf/', '/etc/fonts/' }
local cwd = lfs.currentdir()
local blocked = 'blocked by the PubFlow LaTeX sandbox'

local function norm(p)
  if type(p) ~= 'string' or p:find('%z') then return nil end
  if p:sub(1, 1) ~= '/' then p = cwd .. '/' .. p end
  local parts = {}
  for seg in p:gmatch('[^/]+') do
    if seg == '..' then
      if #parts == 0 then return nil end
      table.remove(parts)
    elseif seg ~= '.' then
      parts[#parts + 1] = seg
    end
  end
  return '/' .. table.concat(parts, '/')
end

local function allowed(p)
  local n = norm(p)
  if not n then return false end
  n = n .. '/'
  for _, a in ipairs(allow) do
    if n:sub(1, #a) == a then return true end
  end
  return false
end

-- Returns nil, message (like io.open) when refused.
local function soft(f)
  return function(name, ...)
    if name ~= nil and not allowed(name) then return nil, blocked end
    return f(name, ...)
  end
end

-- Raises an error (like dofile or lfs.dir) when refused.
local function hard(f)
  return function(name, ...)
    if name ~= nil and not allowed(name) then error(blocked, 2) end
    return f(name, ...)
  end
end

local function by_field(f)
  return function(t, ...)
    local name = type(t) == 'table' and t.filename or t
    if type(name) == 'string' and not allowed(name) then error(blocked, 2) end
    return f(t, ...)
  end
end

-- Helper libraries loaded before this file (luaotfload's lualibs:
-- io.loaddata, file.readdata, dir.glob...) keep their own copy of io.open,
-- so every file function they offer is checked too: any argument that is
-- a path leaving the folder (absolute, ~ or ..) must be in an allowed tree.
local function leaves(a)
  return type(a) == 'string' and (a:sub(1, 1) == '/' or a:sub(1, 1) == '~' or a:find('\\', 1, true)
    or a == '..' or a:find('^%.%./') or a:find('/%.%./') or a:find('/%.%.$'))
end
local function checked(f)
  return function(...)
    for i = 1, select('#', ...) do
      local a = select(i, ...)
      if leaves(a) and not allowed(a) then error(blocked, 2) end
    end
    return f(...)
  end
end
local io_safe = { write = true, read = true, close = true, flush = true, type = true, stdout = true,
                  stderr = true, stdin = true, tmpfile = true }
local fs_name = '^[%a_]*[Rr]ead|^[%a_]*[Ll]oad|[Ss]ave|[Ww]rite|[Cc]opy|^is|[Ee]xist|[Ss]ize|[Aa]ttr|[Gg]lob|[Ff]ind|[Oo]pen|[Ll]ines|[Ss]can|[Cc]ollect|[Ww]alk|[Dd]ir'
local function guard_table(t, pick)
  if type(t) ~= 'table' then return end
  for k, f in pairs(t) do
    if type(f) == 'function' and pick(k) then t[k] = checked(f) end
  end
end
local function fs_like(k)
  if type(k) ~= 'string' then return false end
  for pat in fs_name:gmatch('[^|]+') do
    if k:find(pat) then return true end
  end
  return false
end
guard_table(io, function(k) return not io_safe[k] end)
guard_table(lfs, function() return true end)
guard_table(dir, function() return true end)
guard_table(file, fs_like)

io.open = soft(io.open)
io.lines = hard(io.lines)
io.input = hard(io.input)
io.output = hard(io.output)
loadfile = soft(loadfile)
dofile = hard(dofile)
lfs.dir = hard(lfs.dir)
lfs.attributes = soft(lfs.attributes)
lfs.symlinkattributes = soft(lfs.symlinkattributes)
lfs.link, lfs.chdir, lfs.lock, lfs.unlock = nil, nil, nil, nil
if img then img.scan = by_field(img.scan); img.new = by_field(img.new) end
if pdfe then pdfe.open = hard(pdfe.open) end
if fontloader then fontloader.open = hard(fontloader.open); fontloader.info = hard(fontloader.info) end
package.loadlib = nil
package.cpath = ''
if debug then
  for _, k in ipairs({ 'getupvalue', 'setupvalue', 'upvalueid', 'upvaluejoin', 'getlocal', 'setlocal',
                       'getregistry', 'sethook', 'setuservalue', 'getuservalue', 'setmetatable' }) do
    debug[k] = nil
  end
end
