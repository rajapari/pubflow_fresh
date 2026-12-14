"""Each LaTeX compile in its own user account (W20).

A LaTeX file is a program. TeX and Lua can open files, list folders and
load images by absolute path, so a compile running as the web server's
user could read every other job working at the same time. This launcher
runs as root, beside the unprivileged web server, and runs each compile as
a fresh user id from a pool:

- the job's folder (under WORK_ROOT) is handed to that user and closed to
  everyone else (0700), and WORK_ROOT itself cannot be listed;
- the compile cannot gain privileges (no new privileges, no capabilities)
  and has limits on processes, file size and CPU time;
- TeX runs with kpathsea's paranoid file access (openin_any/openout_any=p),
  restricted shell escape, and LuaLaTeX with --nosocket (not --safer, which
  luaotfload refuses). Lua can still read the container's world-readable
  system files, which hold nothing private; the separate user is what keeps
  other jobs and the app out of reach;
- the font cache it reads is read-only, so one job cannot plant code that
  another loads;
- afterwards every process of that user is killed and the folder handed
  back to the web server.

The web server asks over a Unix socket that only its group can open, and
only says which tool to run in which folder: the launcher builds the
command itself. The container also has no secrets in it (see the X6/W20
notes in the roadmap).

Run as root: python3 texjail.py   (see start.sh)
"""
import json
import os
import re
import secrets
import shutil
import signal
import socketserver
import subprocess
import threading

SOCKET = os.environ.get('TEXJAIL_SOCKET', '/run/texjail/texjail.sock')
WORK_ROOT = os.path.realpath(os.environ.get('TEXJAIL_WORK', '/work'))
SERVER_USER = os.environ.get('TEXJAIL_SERVER_USER', 'appuser')
UID_FIRST, UID_COUNT = 20000, 1000
ENGINES = ('xelatex', 'lualatex', 'pdflatex')
MAX_TIMEOUT = 300
FILE_SIZE_LIMIT = 1024 * 1024 * 1024  # 1 GB per file
PROCESS_LIMIT = 64

# What TeX itself is allowed (kpathsea reads these from the environment).
TEX_ENV = {
    'openin_any': 'p',      # no absolute paths, no .., no dotfiles
    'openout_any': 'p',
    'shell_escape': 'p',    # only the restricted list (bibtex, epstopdf...)
}


class JailError(ValueError):
    """A request the launcher refuses."""


def build_command(tool, engine, work, tex, guard=None):
    """The command for one step of a compile. Shared with server.py, which
    runs the same commands directly when there is no launcher (tests).
    ``guard``: the wrapper that loads sandbox.lua first (LuaLaTeX only)."""
    if tool == 'engine':
        if engine not in ENGINES:
            raise JailError(f'Invalid engine: {engine}')
        # Not --safer: luaotfload refuses to run with it, and LuaLaTeX
        # without luaotfload cannot load any of the multilingual fonts.
        extra = ['--nosocket'] if engine == 'lualatex' else []
        # Relative to the work folder it runs in: paranoid file access
        # refuses absolute paths, the main file's included.
        main = os.path.relpath(tex, work)
        if guard:
            return [engine, *extra, '-interaction=nonstopmode', '-halt-on-error',
                    f'-jobname={os.path.splitext(main)[0]}', guard]
        return [engine, *extra, '-interaction=nonstopmode', '-halt-on-error', main]
    if tool == 'bibtex':
        return ['bibtex', os.path.splitext(os.path.basename(tex))[0]]
    raise JailError(f'Unknown tool: {tool}')


def job_root(work):
    """The job's own folder: the first level under WORK_ROOT that holds
    ``work``. Anything outside WORK_ROOT is refused."""
    real = os.path.realpath(work)
    if not real.startswith(WORK_ROOT + os.sep):
        raise JailError('The work folder is outside the work area')
    first = real[len(WORK_ROOT) + 1:].split(os.sep)[0]
    root = os.path.join(WORK_ROOT, first)
    if not first or not os.path.isdir(root) or os.path.islink(root):
        raise JailError('No such work folder')
    return root


SAFE_NAME = re.compile(r'^[A-Za-z0-9._-]+\.tex$')
GUARD_LUA = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'sandbox.lua')


def _write_guard(root, work, tex):
    """A wrapper that loads sandbox.lua, then the author's file; returns
    the wrapper's name. Written by root before the folder is handed over."""
    tag = secrets.token_hex(6)
    main = os.path.relpath(tex, work)
    if not SAFE_NAME.match(main):
        # \input of an unusual file name is fragile; the job name keeps
        # the output's name the author's.
        safe = f'pubflow-main-{tag}.tex'
        shutil.copyfile(tex, os.path.join(work, safe))
        main = safe
    lua, wrapper = f'pubflow-sandbox-{tag}.lua', f'pubflow-sandbox-{tag}.tex'
    with open(GUARD_LUA, encoding='utf-8') as fh:
        code = fh.read()
    with open(os.path.join(work, lua), 'w', encoding='utf-8') as fh:
        fh.write(f'PUBFLOW_JOB_ROOT = [==[{root}]==]\n' + code)
    with open(os.path.join(work, wrapper), 'w', encoding='utf-8') as fh:
        fh.write('\\directlua{dofile("%s")}\\input{%s}\n' % (lua, main))
    return wrapper


def _no_links(root):
    for dirpath, dirs, files in os.walk(root):
        for name in dirs + files:
            if os.path.islink(os.path.join(dirpath, name)):
                raise JailError('A LaTeX bundle may not contain symbolic links')


def check_request(req):
    if not isinstance(req, dict):
        raise JailError('Bad request')
    tool, engine, work, tex = req.get('tool'), req.get('engine'), req.get('work'), req.get('tex')
    if not all(isinstance(x, str) for x in (work, tex)):
        raise JailError('Bad request')
    root = job_root(work)
    real_tex = os.path.realpath(tex)
    if not real_tex.startswith(os.path.realpath(work) + os.sep) or not real_tex.endswith('.tex'):
        raise JailError('The file to compile must be a .tex file in the work folder')
    timeout = min(int(req.get('timeout') or 240), MAX_TIMEOUT)
    return root, build_command(tool, engine, os.path.realpath(work), real_tex), os.path.realpath(work), timeout


class UidPool:
    def __init__(self):
        self.lock = threading.Lock()
        self.used = set()

    def take(self):
        with self.lock:
            for uid in range(UID_FIRST, UID_FIRST + UID_COUNT):
                if uid not in self.used:
                    self.used.add(uid)
                    return uid
        raise JailError('Too many compiles at once')

    def give_back(self, uid):
        with self.lock:
            self.used.discard(uid)


POOL = UidPool()


def _chown_tree(root, uid, gid):
    for dirpath, dirs, files in os.walk(root):
        os.lchown(dirpath, uid, gid)
        for name in dirs + files:
            os.lchown(os.path.join(dirpath, name), uid, gid)


NAMES = os.path.join('luatex-cache', 'generic', 'names')


def _seed_font_list(root):
    """luaotfload looks for its font list only in the writable cache, and
    would rebuild it (seconds) in every job: give each job a copy of the one
    built with the image."""
    import shutil
    shared = os.path.join(os.environ.get('TEXMFVAR', ''), NAMES)
    if os.path.isdir(shared):
        shutil.copytree(shared, os.path.join(root, '.texmf-cache', NAMES), dirs_exist_ok=True)


def _kill_all(uid):
    for pid in os.listdir('/proc'):
        if not pid.isdigit():
            continue
        try:
            if os.stat(f'/proc/{pid}').st_uid == uid:
                os.kill(int(pid), signal.SIGKILL)
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            pass


def run(req):
    import pwd, resource  # Unix only; the web server's side never needs them
    root, cmd, work, timeout = check_request(req)
    server = pwd.getpwnam(SERVER_USER)
    _no_links(root)
    if req.get('tool') == 'engine' and req.get('engine') == 'lualatex':
        cmd = build_command('engine', 'lualatex', work, os.path.realpath(req['tex']),
                            guard=_write_guard(root, work, os.path.realpath(req['tex'])))
    uid = POOL.take()
    try:
        _seed_font_list(root)
        _chown_tree(root, uid, uid)
        os.chmod(root, 0o700)

        def limits():
            resource.setrlimit(resource.RLIMIT_FSIZE, (FILE_SIZE_LIMIT, FILE_SIZE_LIMIT))
            resource.setrlimit(resource.RLIMIT_NPROC, (PROCESS_LIMIT, PROCESS_LIMIT))
            resource.setrlimit(resource.RLIMIT_CPU, (timeout + 10, timeout + 10))
            resource.setrlimit(resource.RLIMIT_CORE, (0, 0))

        # luaotfload insists on a writable cache: the job's own, thrown away
        # with it, ahead of the shared read-only one built with the image.
        shared = os.environ.get('TEXMFVAR', '')
        env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'HOME': root, 'TMPDIR': root, 'LANG': 'C.UTF-8',
               'TEXMFVAR': shared, 'TEXMFCACHE': f'{root}/.texmf-cache:{shared}', **TEX_ENV}
        jailed = ['setpriv', f'--reuid={uid}', f'--regid={uid}', '--clear-groups', '--no-new-privs',
                  '--inh-caps=-all', '--bounding-set=-all', '--', *cmd]
        try:
            r = subprocess.run(jailed, cwd=work, env=env, capture_output=True, text=True,
                               timeout=timeout, preexec_fn=limits)
            return {'returncode': r.returncode, 'stdout': r.stdout, 'stderr': r.stderr}
        except subprocess.TimeoutExpired:
            return {'timeout': True}
    finally:
        _kill_all(uid)
        _chown_tree(root, server.pw_uid, server.pw_gid)
        os.chmod(root, 0o700)
        POOL.give_back(uid)


class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        try:
            reply = run(json.loads(self.rfile.readline(1024 * 64)))
        except (JailError, ValueError, TypeError, KeyError) as e:
            reply = {'error': str(e)}
        except Exception as e:  # noqa: BLE001
            reply = {'error': f'Sandbox failure: {e}'}
        self.wfile.write(json.dumps(reply).encode() + b'\n')


def serve():
    import pwd

    class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
        daemon_threads = True

    if os.geteuid() != 0:
        raise SystemExit('texjail must run as root')
    group = pwd.getpwnam(SERVER_USER).pw_gid
    os.makedirs(os.path.dirname(SOCKET), exist_ok=True)
    os.chown(os.path.dirname(SOCKET), 0, group)
    os.chmod(os.path.dirname(SOCKET), 0o750)
    if os.path.exists(SOCKET):
        os.remove(SOCKET)
    os.makedirs(WORK_ROOT, exist_ok=True)
    srv = pwd.getpwnam(SERVER_USER)
    os.chown(WORK_ROOT, srv.pw_uid, srv.pw_gid)
    os.chmod(WORK_ROOT, 0o711)  # job users may pass through, nobody may list
    with Server(SOCKET, Handler) as s:
        os.chown(SOCKET, 0, group)
        os.chmod(SOCKET, 0o660)
        s.serve_forever()


# ── The web server's side ────────────────────────────────

class Result:
    def __init__(self, returncode, stdout, stderr=''):
        self.returncode, self.stdout, self.stderr = returncode, stdout, stderr


def call(tool, engine, work, tex, timeout):
    """Ask the launcher to run one step; raises subprocess.TimeoutExpired
    on a timeout, like subprocess.run."""
    import socket
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.settimeout(timeout + 30)
        s.connect(SOCKET)
        s.sendall(json.dumps({'tool': tool, 'engine': engine, 'work': work, 'tex': tex, 'timeout': timeout}).encode() + b'\n')
        data = s.makefile('rb').readline()
    reply = json.loads(data or b'{"error": "The LaTeX sandbox closed the connection"}')
    if reply.get('timeout'):
        raise subprocess.TimeoutExpired(tool, timeout)
    if 'error' in reply:
        raise RuntimeError(reply['error'])
    return Result(reply['returncode'], reply['stdout'], reply.get('stderr', ''))


if __name__ == '__main__':
    serve()
