import { base, baseSepolia, hardhat } from "viem/chains";
import deployments from "./deployments.json";

const localhost = { ...hardhat, rpcUrls: { default: { http: ["http://127.0.0.1:8545"] } } };

export const CHAINS = { 8453: base, 84532: baseSepolia, 31337: localhost };

/** Which chain the live app targets. Set VITE_CHAIN_ID at build time; defaults to Base Sepolia. */
export const CHAIN_ID = Number(import.meta.env.VITE_CHAIN_ID || 84532);
export const CHAIN = CHAINS[CHAIN_ID];
export const DEPLOYMENT = deployments[CHAIN_ID] || null;
export const RPC_URL = import.meta.env.VITE_RPC_URL || CHAIN?.rpcUrls.default.http[0];
export const VERIFIER_URL = import.meta.env.VITE_VERIFIER_URL || "";
export const EXPLORER = CHAIN?.blockExplorers?.default?.url || "";

export const USDC_DECIMALS = 6;
export const CRY_DECIMALS = 18;
