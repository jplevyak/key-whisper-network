import { defineConfig, type Plugin } from "vite";
import { VitePWA } from 'vite-plugin-pwa'
import react from "@vitejs/plugin-react-swc";
import path from "path";
import basicSsl from '@vitejs/plugin-basic-ssl'

import { execSync } from "child_process";

// Get git commit hash
const commitHash = execSync("git rev-parse --short HEAD").toString().trim();

// Limits what the page can load and connect to, so that injected code can't run or send data out.
const contentSecurityPolicy = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'", // UI libraries (e.g. Radix, Sonner) add <style> elements
  "img-src 'self' data: blob:", // Avatars are data: URLs
  "media-src 'self' blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join("; ");

// Only for builds: the development server relies on inline scripts.
const cspPlugin = (): Plugin => ({
  name: "content-security-policy",
  apply: "build",
  transformIndexHtml: () => [
    {
      tag: "meta",
      attrs: { "http-equiv": "Content-Security-Policy", content: contentSecurityPolicy },
      injectTo: "head-prepend", // It only applies to what comes after it
    },
  ],
});

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => ({
  define: {
    __COMMIT_HASH__: JSON.stringify(commitHash),
  },
  server: {
    host: "::",
    port: 8080,
    allowedHosts: ["ccred.xyz", "localhost", "192.168.0.3"],
    proxy: {
      "/api": {
        target: "http://localhost:3000",
        changeOrigin: true,
      },
    },
  },
  plugins: [
    react(),
    cspPlugin(),
    basicSsl(),
    VitePWA({
      registerType: 'autoUpdate',
      injectRegister: 'auto',
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.js',
      devOptions: {
        enabled: true, // Enable PWA in development (optional)
        type: 'module',
      },
      // Optional: Configure manifest options
      manifest: {
        name: 'CCred',
        short_name: 'CCred',
        description: 'CCred Secure Communication',
        theme_color: '#ffffff',
        icons: [
          {
            src: 'public/android-chrome-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: 'public/android-chrome-512x512.png',
            sizes: '512x512',
            type: 'image/png',
          },
        ],
      },
    }),
  ].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  build: {
    sourcemap: true,
  },
}));
