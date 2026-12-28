// Minimal injected-wallet connector (MetaMask, Rabby, Coinbase Wallet extension, …) on viem.
import { createPublicClient, createWalletClient, custom, http } from "viem";
import { CHAIN, CHAIN_ID, RPC_URL } from "./config.js";

export const publicClient = CHAIN ? createPublicClient({ chain: CHAIN, transport: http(RPC_URL) }) : null;

let state = { account: null, chainId: null, hasWallet: typeof window !== "undefined" && !!window.ethereum };
const listeners = new Set();
const set = (patch) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l(state));
};
export const walletState = () => state;
export const subscribeWallet = (fn) => (listeners.add(fn), () => listeners.delete(fn));

export function walletClient() {
  if (!window.ethereum || !state.account) throw new Error("Connect a wallet first");
  return createWalletClient({ account: state.account, chain: CHAIN, transport: custom(window.ethereum) });
}

export async function connect() {
  if (!window.ethereum) throw new Error("No browser wallet found. Install MetaMask, Rabby or Coinbase Wallet.");
  const [account] = await window.ethereum.request({ method: "eth_requestAccounts" });
  const chainId = parseInt(await window.ethereum.request({ method: "eth_chainId" }), 16);
  set({ account, chainId });
  if (chainId !== CHAIN_ID) await switchChain();
}

export async function switchChain() {
  const hex = "0x" + CHAIN_ID.toString(16);
  try {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: hex }] });
  } catch (e) {
    if (e.code !== 4902) throw e;
    await window.ethereum.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId: hex,
        chainName: CHAIN.name,
        nativeCurrency: CHAIN.nativeCurrency,
        rpcUrls: CHAIN.rpcUrls.default.http,
        blockExplorerUrls: CHAIN.blockExplorers ? [CHAIN.blockExplorers.default.url] : [],
      }],
    });
  }
}

if (typeof window !== "undefined" && window.ethereum) {
  window.ethereum.on?.("accountsChanged", (a) => set({ account: a[0] || null }));
  window.ethereum.on?.("chainChanged", (c) => set({ chainId: parseInt(c, 16) }));
  // restore an existing connection silently
  window.ethereum
    .request({ method: "eth_accounts" })
    .then(async (a) => {
      if (!a[0]) return;
      const chainId = parseInt(await window.ethereum.request({ method: "eth_chainId" }), 16);
      set({ account: a[0], chainId });
    })
    .catch(() => {});
}
