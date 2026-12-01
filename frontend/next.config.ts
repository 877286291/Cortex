import type {NextConfig} from "next";

// The Cortex FastAPI backend. Override with CORTEX_BACKEND_URL if it runs elsewhere.
const BACKEND_URL = process.env.CORTEX_BACKEND_URL ?? "http://localhost:4111";

const nextConfig: NextConfig = {
  // CRITICAL: the AG-UI stream at /copilotkit is SSE (text/event-stream).
  // Next's default gzip compression buffers those small frames in the
  // deflate encoder, so browsers (which send Accept-Encoding: gzip) receive
  // no events in real time — the chat appears frozen for minutes and every
  // card (approval/question) is invisible until the stream ends and flushes.
  // Compression is off; the app runs on localhost/LAN where it buys nothing.
  compress: false,
  // PPR (cacheComponents) prerenders the /[chatId] route, but usePathname()
  // blocks that prerender, which suspends concurrent renders and stalls
  // real-time chat updates for minutes. This app streams live AG-UI events,
  // so PPR buys nothing here — keep it off.
  cacheComponents: false,
  // The app is reached both via localhost and the machine's LAN IP; allow both
  // so dev resources (HMR websocket, fonts) are not blocked cross-origin.
  allowedDevOrigins: ["127.0.0.1", "localhost", "192.168.0.172"],
  experimental: {
    agentUpgrade: "security",
    // Next's proxy truncates request bodies at 10MB by default — a workspace
    // upload above that would send a partial multipart, the backend would
    // hang ~30s waiting for the rest and answer 500. Raise the cap so large
    // xlsx/pptx uploads stream through (the body is buffered in Node up to
    // this size before being proxied).
    proxyClientMaxBodySize: "512mb",
  },
  devIndicators: {
    position: "bottom-right",
  },
  // Proxy the backend routes same-origin so the session cookie (cortex_token)
  // works without CORS and the AG-UI SSE stream stays on one connection.
  async rewrites() {
    return [
      {source: "/copilotkit", destination: `${BACKEND_URL}/copilotkit`},
      {source: "/agent/:path*", destination: `${BACKEND_URL}/agent/:path*`},
      {source: "/auth/:path*", destination: `${BACKEND_URL}/auth/:path*`},
      {source: "/workspace/:path*", destination: `${BACKEND_URL}/workspace/:path*`},
    ];
  },
  images: {
    remotePatterns: [
      {
        hostname: "heroui-assets.nyc3.cdn.digitaloceanspaces.com",
        protocol: "https",
      },
      {
        hostname: "img.heroui.chat",
        protocol: "https",
      },
    ],
  },
};

export default nextConfig;
