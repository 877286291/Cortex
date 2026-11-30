import type {NextConfig} from "next";

// The Cortex FastAPI backend. Override with CORTEX_BACKEND_URL if it runs elsewhere.
const BACKEND_URL = process.env.CORTEX_BACKEND_URL ?? "http://localhost:4111";

const nextConfig: NextConfig = {
  cacheComponents: true,
  // The app is reached both via localhost and the machine's LAN IP; allow both
  // so dev resources (HMR websocket, fonts) are not blocked cross-origin.
  allowedDevOrigins: ["127.0.0.1", "localhost", "192.168.0.172"],
  experimental: {
    agentUpgrade: "security",
  },
  devIndicators: {
    position: "bottom-right",
  },
  // Proxy the backend routes same-origin so the session cookie (cortex_token)
  // works without CORS and the AG-UI SSE stream stays on one connection.
  async rewrites() {
    return [
      {source: "/copilotkit", destination: `${BACKEND_URL}/copilotkit`},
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
