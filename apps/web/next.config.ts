import type { NextConfig } from "next";

const config: NextConfig = {
  transpilePackages: ["@incident-room/db", "@incident-room/shared"],
  serverExternalPackages: ["pg"],
  poweredByHeader: false,
};
export default config;
