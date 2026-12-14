FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    texlive-xetex texlive-fonts-recommended texlive-lang-all \
    python3 python3-pip && rm -rf /var/lib/apt/lists/*
# Script coverage for Word/ODT manuscripts converted via Pandoc (see
# apps/worker/src/lib/latex-source.ts MULTILINGUAL_PREAMBLE): Noto covers
# Tamil, Devanagari, Greek and more; TeX Live already ships Amiri (Arabic),
# Fandol (Chinese) and DejaVu (maths symbols). Kept as its own layer so
# changing fonts never forces the multi-GB TeX Live layer above to rebuild.
RUN apt-get update && apt-get install -y --no-install-recommends \
    texlive-luatex fonts-noto-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*
RUN pip3 install flask gunicorn py7zr --break-system-packages

# W20: one font cache for every compile user, built now and read-only at run
# time (a compile cannot plant code in it for the next one). Building it here
# also saves ~10s on the first compile after each start.
ENV TEXMFVAR=/opt/texmf-var
COPY warm-fonts.tex /tmp/warm/
RUN mkdir -p /opt/texmf-var && export TEXMFCACHE=/opt/texmf-var && luaotfload-tool --update \
    && cd /tmp/warm && lualatex -interaction=nonstopmode warm-fonts.tex > /dev/null \
    && rm -rf /tmp/warm && chmod -R a+rX,go-w /opt/texmf-var

# W20: TeX's own file access is paranoid (no absolute paths, no .., no
# dotfiles) and shell escape is limited to the restricted list. Each compile
# runs as its own user through texjail.py, in TMPDIR (the launcher's work
# area); the app files are not readable by compile users.
ENV openin_any=p openout_any=p shell_escape=p \
    TEXJAIL_SOCKET=/run/texjail/texjail.sock TEXJAIL_WORK=/work TMPDIR=/work
RUN useradd -m appuser
WORKDIR /app
COPY server.py texjail.py sandbox.lua start.sh ./
RUN chown -R root:appuser /app && chmod 0750 /app && chmod 0640 /app/*.py /app/sandbox.lua && chmod 0750 /app/start.sh
EXPOSE 5001
CMD ["/app/start.sh"]
