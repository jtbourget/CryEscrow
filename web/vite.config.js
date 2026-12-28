import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The live app chunk carries the Solana libraries (~150 KB gzipped); it is lazy-loaded.
export default defineConfig({ plugins: [react()], build: { chunkSizeWarningLimit: 600 } });
