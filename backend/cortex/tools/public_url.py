"""Public HTTP destinations, checked on every redirect."""
import asyncio
import ipaddress
import re
import socket
from urllib.parse import urlsplit


def safe_url(url):
    if not isinstance(url, str) or len(url) > 1500 or re.search(r"[\s<>\\\[\]]", url):
        return False
    try:
        parsed = urlsplit(url)
        host = parsed.hostname or ""
        http = parsed.scheme == "http"
        if ((not http and parsed.scheme != "https") or parsed.username is not None or parsed.port not in (None, 80 if http else 443)
                or "." not in host or host.endswith((".", ".local", ".internal", ".localhost"))
                or re.search(r"(?i)[?&](?:token|key|api_key|signature|password|access_token)=", url)):
            return False
        try:
            ipaddress.ip_address(host)
        except ValueError:
            return True
        return False
    except ValueError:
        return False


async def public_fetch_request(request):
    """Check the actual destination on each redirect, before sending the request."""
    if not safe_url(str(request.url)):
        raise ValueError("Non-public web URL")
    addresses = await asyncio.get_running_loop().getaddrinfo(request.url.host, request.url.port or (80 if request.url.scheme == "http" else 443), type=socket.SOCK_STREAM)
    ips = [ipaddress.ip_address(row[4][0]) for row in addresses]
    if not ips or any(not ip.is_global or ip.is_multicast for ip in ips):
        raise ValueError("Non-public web destination")
