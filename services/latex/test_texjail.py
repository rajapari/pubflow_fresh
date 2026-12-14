"""W20: what the LaTeX sandbox launcher accepts and the commands it builds.
The launcher itself needs root and Linux; services/test_sandbox_live.py
checks the running service.

Run: python -m pytest services/latex/test_texjail.py -q
"""
import os

import pytest

import texjail


@pytest.fixture()
def work(tmp_path, monkeypatch):
    root = os.path.realpath(tmp_path / 'work')
    os.makedirs(os.path.join(root, 'job1', 'src', 'paper'))
    monkeypatch.setattr(texjail, 'WORK_ROOT', root)
    tex = os.path.join(root, 'job1', 'src', 'paper', 'main.tex')
    open(tex, 'w').write('x')
    return root, tex


def req(work, tex, **kw):
    return {'tool': 'engine', 'engine': 'lualatex', 'work': os.path.dirname(tex), 'tex': tex, **kw}


def test_a_job_inside_the_work_area_is_accepted(work):
    root, tex = work
    job, cmd, cwd, timeout = texjail.check_request(req(work, tex, timeout=999))
    assert job == os.path.join(root, 'job1')
    assert cwd == os.path.dirname(tex)
    assert cmd == ['lualatex', '--nosocket', '-interaction=nonstopmode', '-halt-on-error', 'main.tex']
    assert timeout == texjail.MAX_TIMEOUT


@pytest.mark.parametrize('change', [
    {'work': '/etc'}, {'work': '/tmp'}, {'tex': '/etc/passwd'},
])
def test_folders_and_files_outside_the_work_area_are_refused(work, change):
    root, tex = work
    with pytest.raises(texjail.JailError):
        texjail.check_request({**req(work, tex), **change})


def test_the_work_area_itself_is_not_a_job(work):
    root, tex = work
    with pytest.raises(texjail.JailError):
        texjail.check_request({**req(work, tex), 'work': root})


def test_only_tex_files_in_the_work_folder_compile(work):
    root, tex = work
    other = os.path.join(root, 'job1', 'src', 'paper', 'main.lua')
    open(other, 'w').write('x')
    with pytest.raises(texjail.JailError):
        texjail.check_request(req(work, other))
    with pytest.raises(texjail.JailError):  # escapes the folder it runs in
        texjail.check_request({**req(work, tex), 'work': os.path.join(root, 'job1', 'src', 'paper', 'sub')})


@pytest.mark.parametrize('bad', [{'engine': 'luatex --shell-escape'}, {'engine': 'sh'}, {'tool': 'kpsewhich'}, {'work': 3}])
def test_only_known_tools_and_engines_run(work, bad):
    root, tex = work
    with pytest.raises(texjail.JailError):
        texjail.check_request({**req(work, tex), **bad})


def test_bibtex_command():
    assert texjail.build_command('bibtex', 'lualatex', '/w/a', '/w/a/main.tex') == ['bibtex', 'main']


def test_lualatex_loads_the_lua_guard_first_under_the_authors_job_name():
    cmd = texjail.build_command('engine', 'lualatex', '/w/a', '/w/a/main.tex', guard='pubflow-sandbox-x.tex')
    assert cmd[-2:] == ['-jobname=main', 'pubflow-sandbox-x.tex']
    assert '--nosocket' in cmd and '--shell-escape' not in cmd


def test_the_wrapper_loads_the_guard_then_the_authors_file(work):
    root, tex = work
    name = texjail._write_guard(os.path.join(root, 'job1'), os.path.dirname(tex), tex)
    folder = os.path.dirname(tex)
    wrapper = open(os.path.join(folder, name)).read()
    lua_name = name.replace('.tex', '.lua')
    assert wrapper == '\\directlua{dofile("%s")}\\input{main.tex}\n' % lua_name
    lua = open(os.path.join(folder, lua_name)).read()
    assert lua.startswith(f'PUBFLOW_JOB_ROOT = [==[{os.path.join(root, "job1")}]==]\n')
    assert 'io.open = soft(io.open)' in lua


def test_an_unusual_main_file_name_is_compiled_through_a_copy(work):
    root, tex = work
    odd = os.path.join(os.path.dirname(tex), 'my paper (final).tex')
    open(odd, 'w').write('body')
    name = texjail._write_guard(os.path.join(root, 'job1'), os.path.dirname(tex), odd)
    wrapper = open(os.path.join(os.path.dirname(tex), name)).read()
    copy = wrapper.split('\\input{')[1].rstrip('}\n')
    assert copy.startswith('pubflow-main-') and open(os.path.join(os.path.dirname(tex), copy)).read() == 'body'


@pytest.mark.skipif(not hasattr(os, 'symlink') or os.name == 'nt', reason='symlinks need Unix')
def test_bundles_with_symbolic_links_are_refused(work):
    root, tex = work
    os.symlink('/etc/passwd', os.path.join(os.path.dirname(tex), 'p.tex'))
    with pytest.raises(texjail.JailError):
        texjail._no_links(os.path.join(root, 'job1'))
