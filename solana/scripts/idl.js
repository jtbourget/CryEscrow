// Build the IDL and copy it to the web app.
// On Windows, `anchor idl build` can't link a host dependency
// (spl-token-confidential-transfer-proof-generation builds as a DLL; MSVC fails with LNK1181),
// so there this script runs the same build inside WSL. Set WSL_DISTRO to pick a distro (default Ubuntu).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const build = "anchor idl build -p cry_escrow -o target/idl/cry_escrow.json -t target/types/cry_escrow.ts";

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: root, stdio: "inherit" });
  if (r.error) throw r.error;
  if (r.status !== 0) process.exit(r.status ?? 1);
}

fs.mkdirSync(path.join(root, "target/idl"), { recursive: true });
fs.mkdirSync(path.join(root, "target/types"), { recursive: true });

if (process.platform === "win32") {
  const distro = process.env.WSL_DISTRO || "Ubuntu";
  const probe = spawnSync("wsl", ["-d", distro, "--", "wslpath", "-a", root.replace(/\\/g, "/")], { encoding: "utf8" });
  if (probe.status !== 0) {
    console.error(`WSL distro "${distro}" isn't available. Install WSL with Anchor 0.31.1, or set WSL_DISTRO.`);
    process.exit(1);
  }
  const dir = probe.stdout.replace(/\0/g, "").trim();
  console.log(`Building the IDL in WSL (${distro}) at ${dir}`);
  // A separate target dir keeps WSL's build from clobbering the Windows one.
  run("wsl", ["-d", distro, "--", "bash", "-lc", `cd '${dir}' && CARGO_TARGET_DIR="$HOME/.cache/cry-idl-target" ${build}`]);
} else {
  run("sh", ["-c", build]);
}

fs.copyFileSync(path.join(root, "target/idl/cry_escrow.json"), path.join(root, "../web/src/chain/idl.json"));
console.log("IDL written to target/idl/cry_escrow.json and web/src/chain/idl.json");
