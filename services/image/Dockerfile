FROM python:3.12-slim
WORKDIR /app
# EPS and SVG artwork (vector.py)
RUN apt-get update && apt-get install -y --no-install-recommends ghostscript librsvg2-bin fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
RUN pip install --no-cache-dir flask Pillow numpy pymupdf gunicorn
COPY server.py forensics.py vector.py ./
RUN useradd -m appuser && chown -R appuser:appuser /app
USER appuser
EXPOSE 5002
CMD ["gunicorn", "--bind", "0.0.0.0:5002", "--timeout", "120", "server:app"]
