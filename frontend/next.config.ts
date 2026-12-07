import type { NextConfig } from "next";

// Where the Next server finds the FastAPI backend. The browser calls
// /backend/... on the dashboard's own address and Next forwards it, so the
// backend can stay on 127.0.0.1 and other devices on the network only need
// the dashboard's port (set NEXT_PUBLIC_API_URL=/backend to use this).
const backendUrl = (process.env.BACKEND_URL || "http://localhost:8000").replace(/\/+$/, "");

const nextConfig: NextConfig = {
  // Hosts other than localhost that may open the dev server, e.g. this PC's
  // network address for a phone on the same Wi-Fi (comma-separated).
  allowedDevOrigins: (process.env.DEV_ALLOWED_ORIGINS || "")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean),
  async rewrites() {
    return [
      // These collections live at "/" under their router's prefix (backend/main.py),
      // so FastAPI answers "/incidents" with a redirect to an absolute
      // http://localhost:8000/incidents/ that a browser elsewhere can't follow.
      // Add the slash here so the redirect never happens.
      {
        source: "/backend/:collection(incidents|alerts|maintenance-windows|services)",
        destination: `${backendUrl}/:collection/`,
      },
      { source: "/backend/:path*", destination: `${backendUrl}/:path*` },
    ];
  },
};

export default nextConfig;
