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

WORKDIR /opt/Cortex/backend

# deps first (layer cache), then code (changes frequently)
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .

EXPOSE 4111

CMD ["python3", "-m", "uvicorn", "app:app", "--host", "0.0.0.0", "--port", "4111"]
