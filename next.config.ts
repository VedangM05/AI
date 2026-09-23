import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactCompiler: true,
  // pdf-parse (via pdfjs-dist) resolves its worker as a runtime dynamic import;
  // bundling it breaks that resolution, so run it as plain unbundled Node code.
  serverExternalPackages: ["pdf-parse", "pdfjs-dist"],
};

export default nextConfig;
