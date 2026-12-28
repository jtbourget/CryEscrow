// Load verifier/.env (if present) before any other module reads process.env.
// Variables already set in the shell win.
import fs from "node:fs";
if (fs.existsSync(".env")) process.loadEnvFile(".env");
