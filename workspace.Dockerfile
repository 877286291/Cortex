# Cortex per-user workspace image.
#
# Base: debian slim, extended with the tools an agent commonly needs
# (python3, pip, curl, wget, git, jq, …). Built by src/workspace/workspace.ts
# (ensureWorkspace) when the image is absent:
#   docker build -f workspace.Dockerfile -t cortex-workspace:<ver> .
#
# Mirror notes (measured on this host's egress):
#   apt → domestic mirror over PLAIN HTTP. HTTPS to domestic apt mirrors fails
#         cert verification here (TLS interception on the egress), but HTTP
#         works and is fast. Default = Aliyun (http); Huawei is even faster
#         (pass --build-arg APT_MIRROR=huawei). Official deb.debian.org works
#         but its .deb pool is extremely slow from here.
#   pip → Tsinghua (https) by default; a domestic index is the safe default on
#         this kind of egress. The URL must end with /simple/ so pip resolves
#         package pages as <index>/<pkg>/.
FROM debian:trixie-slim

# aliyun | huawei | tuna | official   (all over HTTP for apt)
ARG APT_MIRROR=aliyun
ARG PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple/
ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PIP_BREAK_SYSTEM_PACKAGES=1

# apt source. The trixie base ships a deb822 `debian.sources`; replace it with
# classic one-line sources on the chosen (HTTP) mirror.
RUN set -eux; \
    case "$APT_MIRROR" in \
      aliyun)  base="http://mirrors.aliyun.com/debian"; \
               sec="http://mirrors.aliyun.com/debian-security";; \
      huawei)  base="http://mirrors.huaweicloud.com/debian"; \
               sec="http://mirrors.huaweicloud.com/debian-security";; \
      tuna)    base="http://mirrors.tuna.tsinghua.edu.cn/debian"; \
               sec="http://mirrors.tuna.tsinghua.edu.cn/debian-security";; \
      *)       base="http://deb.debian.org/debian"; \
               sec="http://deb.debian.org/debian-security";; \
    esac; \
    rm -f /etc/apt/sources.list.d/debian.sources; \
    printf 'deb %s trixie main\n' "$base" > /etc/apt/sources.list; \
    printf 'deb %s trixie-updates main\n' "$base" >> /etc/apt/sources.list; \
    printf 'deb %s trixie-security main\n' "$sec" >> /etc/apt/sources.list

RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        wget \
        git \
        jq \
        unzip \
        zip \
        nano \
        tree \
        python3 \
        python3-pip \
        python3-venv \
    && rm -rf /var/lib/apt/lists/*

# System-wide pip mirror (official pypi.org is unreachable from this egress).
# trusted-host is derived from the index URL so it works for any mirror.
RUN set -eux; \
    host="${PIP_INDEX_URL#*://}"; host="${host%%/*}"; \
    printf '[global]\nindex-url = %s\ntrusted-host = %s\n' \
        "$PIP_INDEX_URL" "$host" > /etc/pip.conf
