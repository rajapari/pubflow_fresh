FROM python:3.12-slim

# Java runtime for epubcheck (EPUB validation); lxml for JATS structure.
RUN apt-get update \
 && apt-get install -y --no-install-recommends default-jre-headless curl unzip \
 && rm -rf /var/lib/apt/lists/*

ARG EPUBCHECK_VERSION=5.1.0
RUN curl -fsSL -o /tmp/epubcheck.zip \
      https://github.com/w3c/epubcheck/releases/download/v${EPUBCHECK_VERSION}/epubcheck-${EPUBCHECK_VERSION}.zip \
 && unzip -q /tmp/epubcheck.zip -d /opt \
 && mv /opt/epubcheck-${EPUBCHECK_VERSION} /opt/epubcheck \
 && rm /tmp/epubcheck.zip

# The official JATS 1.3 (MathML3) and BITS 2.1 DTDs from NLM, checksums pinned.
ARG NCBI_JATS=https://ftp.ncbi.nih.gov/pub/jats
RUN mkdir -p /opt/dtd && cd /opt/dtd \
 && curl -fsSL -O ${NCBI_JATS}/archiving/1.3/JATS-Archiving-1-3-MathML3-DTD.zip \
 && curl -fsSL -O ${NCBI_JATS}/publishing/1.3/JATS-Publishing-1-3-MathML3-DTD.zip \
 && curl -fsSL -O ${NCBI_JATS}/articleauthoring/1.3/JATS-Authoring-1-3-MathML3-DTD.zip \
 && curl -fsSL -O ${NCBI_JATS}/extensions/bits/2.1/BITS-2-1-DTD.zip \
 && printf '%s\n' \
    '0c646d2eeb5fe41d8093143e6684550267d6c82e97d88bbdaea5ec2299f0bc15  JATS-Archiving-1-3-MathML3-DTD.zip' \
    '41ddeaf6eeb04eb64244e9894212e0aaeafdbb9114d20602da2d855ad39b9b7b  JATS-Publishing-1-3-MathML3-DTD.zip' \
    '9dad6e38d0d59e541e67b4e91862fea3d81b38aa92e98c4e4dcf5fe94e7908f9  JATS-Authoring-1-3-MathML3-DTD.zip' \
    'ede24a371ac92c9d43d5a667d3dae65deefb9acf7d64e732ec7b7271d770de2e  BITS-2-1-DTD.zip' \
    | sha256sum -c - \
 && for z in *.zip; do unzip -q "$z" -x '__MACOSX/*'; done \
 && rm *.zip
ENV DTD_DIR=/opt/dtd

WORKDIR /app
RUN pip install --no-cache-dir flask lxml gunicorn
COPY server.py .

RUN useradd -m appuser && chown -R appuser:appuser /app /opt/epubcheck
USER appuser

EXPOSE 4300
CMD ["gunicorn", "--bind", "0.0.0.0:4300", "--timeout", "240", "server:app"]
