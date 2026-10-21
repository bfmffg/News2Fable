import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // 原生模块不能被打包进 serverless/edge bundle
  serverExternalPackages: ["node-llama-cpp", "jsdom"],
  experimental: {
    serverActions: {
      bodySizeLimit: "2mb",
    },
  },
};

export default nextConfig;
