FROM ubuntu:24.04
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
    texlive-xetex texlive-fonts-recommended texlive-lang-all \
    python3 python3-pip && rm -rf /var/lib/apt/lists/*
# Script coverage for Word/ODT manuscripts converted via Pandoc (see
# apps/worker/src/processors/latex.ts MULTILINGUAL_PREAMBLE): Noto covers
# Tamil, Devanagari, Greek and more; TeX Live already ships Amiri (Arabic),
# Fandol (Chinese) and DejaVu (maths symbols). Kept as its own layer so
# changing fonts never forces the multi-GB TeX Live layer above to rebuild.
RUN apt-get update && apt-get install -y --no-install-recommends \
    texlive-luatex fonts-noto-core fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*
RUN pip3 install flask gunicorn py7zr --break-system-packages
WORKDIR /app
COPY server.py .
RUN useradd -m appuser && chown -R appuser:appuser /app
USER appuser
# Build LuaLaTeX's font database now rather than inside the first
# typesetting job after every container start (adds ~10s to that job).
RUN luaotfload-tool --update
EXPOSE 5001
CMD ["gunicorn", "--bind", "0.0.0.0:5001", "--workers", "2", "--timeout", "300", "server:app"]
