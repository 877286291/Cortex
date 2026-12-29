# Cortex backend (FastAPI + LangGraph).
#
# The backend drives the per-user workspace containers via the host `docker`
# CLI. Instead of apt-installing docker.io inside the image (slow on this
# egress), the container is run with the host's docker binary + /var/run/
# docker.sock bind-mounted (see docker-compose.yml) — so this image stays a
# plain Python app and builds fast.

FROM python:3.10-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_BREAK_SYSTEM_PACKAGES=1 \
    HOME=/root

# Headless Chromium (the agent's `browser` tool drives it over CDP to verify
# the web pages it writes) + CJK fonts so Chinese pages render in screenshots
# + headless LibreOffice (workspace Office files preview as converted PDFs).
# apt over an HTTP domestic mirror (HTTPS to domestic mirrors fails cert
# verification on this egress; official deb.debian.org is extremely slow).
ARG APT_MIRROR=aliyun
RUN set -eux; \
    case "$APT_MIRROR" in \
      aliyun)  base="http://mirrors.aliyun.com/debian"; \
               sec="http://mirrors.aliyun.com/debian-security";; \
      huawei)  base="http://mirrors.huaweicloud.com/debian"; \
               sec="http://mirrors.huaweicloud.com/debian-security";; \
      tuna)    base="http://mirrors.tuna.tsinghua.edu.cn/debian"; \
               sec="http://mirrors.tuna.tsinghua.edu.cn/debian-security";; \
      *)       base="http://deb.debian.org"; \
               sec="http://deb.debian.org";; \
    esac; \
    rm -f /etc/apt/sources.list.d/debian.sources; \
    printf 'deb %s bookworm main\n' "$base" > /etc/apt/sources.list; \
    printf 'deb %s bookworm-updates main\n' "$base" >> /etc/apt/sources.list; \
    printf 'deb %s bookworm-security main\n' "$sec" >> /etc/apt/sources.list; \
    apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        chromium \
        tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng \
        fonts-noto-cjk \
        libreoffice-writer \
        libreoffice-calc \
        libreoffice-impress \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/Cortex/backend

# deps first (layer cache), then code (changes frequently)
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .

EXPOSE 4111

CMD ["python3", "-m", "uvicorn", "app:app", "--host", "0.0.0.0", "--port", "4111"]
