// Copies the escrow ABI and every deployments/*.json into web/src/chain/ for the live app.
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const outDir = path.join(root, "..", "web", "src", "chain");
fs.mkdirSync(outDir, { recursive: true });

const art = JSON.parse(fs.readFileSync(path.join(root, "artifacts/contracts/CryEscrow.sol/CryEscrow.json"), "utf8"));
fs.writeFileSync(path.join(outDir, "escrowAbi.json"), JSON.stringify(art.abi, null, 2) + "\n");

const depDir = path.join(root, "deployments");
const deployments = {};
if (fs.existsSync(depDir)) {
  for (const f of fs.readdirSync(depDir).filter((f) => f.endsWith(".json"))) {
    const d = JSON.parse(fs.readFileSync(path.join(depDir, f), "utf8"));
    deployments[d.chainId] = d;
  }
}
fs.writeFileSync(path.join(outDir, "deployments.json"), JSON.stringify(deployments, null, 2) + "\n");
console.log(`Wrote ABI + ${Object.keys(deployments).length} deployment(s) to ${outDir}`);
