import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": resolve(__dirname, "./src"),
    },
  },
  base: "./",
  build: {
    outDir: resolve(__dirname, "../dist/web-ui"),
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/node_modules/react/") || id.includes("/node_modules/react-dom/") || id.includes("/node_modules/scheduler/")) {
            return "react";
          }
          if (id.includes("/node_modules/@radix-ui/")) {
            return "radix";
          }
          if (id.includes("/node_modules/marked/") || id.includes("/node_modules/dompurify/") || id.includes("/node_modules/highlight.js/")) {
            return "markdown";
          }
          if (id.includes("/node_modules/lucide-react/")) {
            return "icons";
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/v1": {
        target: process.env.PIPICLAW_DEV_API ?? "http://127.0.0.1:8787",
        changeOrigin: false,
        ws: true,
      },
    },
  },
});
