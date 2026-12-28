import fs from "node:fs";
import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

// Refuse a mainnet build while the legal pages still carry the "Draft" notice:
// VITE_TOS_URL opens the mainnet app, so the pages it points at must be final.
function legalGate(mode) {
  const env = { ...loadEnv(mode, process.cwd(), "VITE_"), ...process.env };
  if (env.VITE_SOLANA_CLUSTER !== "mainnet-beta") return;
  for (const f of ["public/legal/terms.html", "public/legal/privacy.html"]) {
    if (!fs.existsSync(f)) continue;
    const html = fs.readFileSync(f, "utf8");
    if (html.includes('class="draft"')) {
      throw new Error(`${f} is still a draft. Have counsel finalize it and remove the Draft notice before a mainnet build.`);
    }
    const blanks = html.match(/class="fill"/g)?.length ?? 0;
    if (blanks) throw new Error(`${f} still has ${blanks} unfilled [placeholder]s. Fill them in before a mainnet build.`);
  }
}

// The live app chunk carries the Solana libraries (~150 KB gzipped); it is lazy-loaded.
export default defineConfig(({ mode }) => {
  legalGate(mode);
  return { plugins: [react()], build: { chunkSizeWarningLimit: 600 } };
});
