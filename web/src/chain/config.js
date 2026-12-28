import deployments from "./deployments.json";

/**
 * Which Solana cluster the live app targets: localnet, devnet or mainnet-beta.
 * Set VITE_SOLANA_CLUSTER at build time; defaults to devnet.
 * deployments.json is written by solana/scripts/setup.js (program id, mints, pool).
 */
export const CLUSTER = import.meta.env.VITE_SOLANA_CLUSTER || "devnet";
const DEFAULT_RPC = {
  localnet: "http://127.0.0.1:8899",
  devnet: "https://api.devnet.solana.com",
  "mainnet-beta": "https://api.mainnet-beta.solana.com",
};
export const CLUSTER_NAME = { localnet: "Solana localnet", devnet: "Solana devnet", "mainnet-beta": "Solana" }[CLUSTER] || CLUSTER;
export const IS_MAINNET = CLUSTER === "mainnet-beta";
export const DEPLOYMENT = deployments[CLUSTER] || null;
// Use a dedicated RPC (Helius, Triton, QuickNode…) in production: the public ones rate-limit.
export const RPC_URL = import.meta.env.VITE_RPC_URL || DEFAULT_RPC[CLUSTER];
/** Wallet Standard chain id. */
export const WALLET_CHAIN = { localnet: "solana:localnet", devnet: "solana:devnet", "mainnet-beta": "solana:mainnet" }[CLUSTER];
export const VERIFIER_URL = import.meta.env.VITE_VERIFIER_URL || "";

const q = CLUSTER === "mainnet-beta" ? "" : CLUSTER === "localnet" ? "?cluster=custom&customUrl=" + encodeURIComponent(RPC_URL) : `?cluster=${CLUSTER}`;
export const explorer = (kind, id) => `https://explorer.solana.com/${kind}/${id}${q}`;

export const USDC_DECIMALS = 6;
export const CRY_DECIMALS = 9;
