import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  /* config options here */
  cacheComponents: true,
  // Year of the build, used for the footer copyright in prerendered HTML (the browser updates it on load).
  env: { NEXT_PUBLIC_BUILD_YEAR: String(new Date().getFullYear()) },
  partialPrefetching: true,
  // Hosted without a shared custom domain (e.g. *.vercel.app + *.onrender.com), the browser must call the
  // API on the website's own origin so the SameSite=Lax session cookie stays first-party. When BACKEND_URL
  // is set, /api/v1/* is proxied to it; set NEXT_PUBLIC_API_URL=/api/v1 alongside it.
  async rewrites() {
    const backend = process.env.BACKEND_URL?.replace(/\/+$/, "");
    return backend ? [{ source: "/api/v1/:path*", destination: `${backend}/api/v1/:path*` }] : [];
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
