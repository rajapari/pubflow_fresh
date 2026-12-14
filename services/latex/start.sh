#!/bin/sh
# W20: the compile launcher (texjail.py) runs as root and starts each compile
# as its own user; the web server itself runs unprivileged as appuser.
set -e
python3 /app/texjail.py &
i=0
while [ ! -S "$TEXJAIL_SOCKET" ] && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
[ -S "$TEXJAIL_SOCKET" ] || { echo "The LaTeX sandbox launcher did not start" >&2; exit 1; }
exec env HOME=/home/appuser setpriv --reuid=appuser --regid=appuser --init-groups \
  gunicorn --bind 0.0.0.0:5001 --workers 2 --timeout 300 --chdir /app server:app
