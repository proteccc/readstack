import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  experimental: {
    serverActions: {
      bodySizeLimit: "36mb",
    },
    middlewareClientMaxBodySize: 36 * 1024 * 1024, // 36 MB for file uploads
  },
};

export default nextConfig;
