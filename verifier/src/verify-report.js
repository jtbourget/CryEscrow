// Check that a report really came from the published verifier key.
//   node src/verify-report.js <report-url-or-file> <expected-signer-pubkey>
import fs from "node:fs";
import { verifyReport } from "./sign.js";

const [src, expected] = process.argv.slice(2);
if (!src || !expected) {
  console.error("usage: node src/verify-report.js <url|file> <signer public key>");
  process.exit(2);
}
const raw = src.startsWith("http") ? await (await fetch(src)).text() : fs.readFileSync(src, "utf8");
const report = JSON.parse(raw);
const ok = verifyReport(report, expected);
console.log(ok ? `VALID: signed by ${expected}` : `INVALID: not signed by ${expected} (report claims ${report.signer})`);
process.exit(ok ? 0 : 1);
