// Wallet Standard connector: Phantom, Solflare, Backpack and other Solana wallets register
// themselves here, so no per-wallet adapters are needed.
import { getWallets } from "@wallet-standard/app";
import { PublicKey } from "@solana/web3.js";
import { WALLET_CHAIN } from "./config.js";

const isSolana = (w) =>
  w.chains?.some((c) => c.startsWith("solana:")) && w.features["standard:connect"] && w.features["solana:signTransaction"];

let state = { wallets: [], wallet: null, account: null, publicKey: null };
const listeners = new Set();
const set = (patch) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l(state));
};
export const walletState = () => state;
export const subscribeWallet = (fn) => (listeners.add(fn), () => listeners.delete(fn));

const LAST = "cry-wallet";

let unsubscribe = null;
function use(wallet, account) {
  if (wallet !== state.wallet) {
    unsubscribe?.();
    // follow account switches inside the wallet
    unsubscribe = wallet?.features["standard:events"]?.on("change", ({ accounts }) => {
      if (accounts) use(wallet, accounts[0] || null);
    }) || null;
  }
  set({ wallet, account, publicKey: account ? new PublicKey(account.address) : null });
  if (wallet) localStorage.setItem(LAST, wallet.name);
}

export async function connect(name) {
  const wallet = state.wallets.find((w) => w.name === name) || state.wallets[0];
  if (!wallet) throw new Error("No Solana wallet found. Install Phantom, Solflare or Backpack.");
  const { accounts } = await wallet.features["standard:connect"].connect();
  use(wallet, accounts[0] || null);
}

export async function disconnect() {
  await state.wallet?.features["standard:disconnect"]?.disconnect();
  localStorage.removeItem(LAST);
  use(null, null);
}

/** Sign a serialized transaction with the connected wallet. Returns signed bytes. */
export async function signTransaction(bytes) {
  if (!state.account) throw new Error("Connect a wallet first");
  const [out] = await state.wallet.features["solana:signTransaction"].signTransaction({
    account: state.account,
    transaction: bytes,
    chain: WALLET_CHAIN,
  });
  return out.signedTransaction;
}

/** Sign a plain message (free, moves no funds). Returns the signature bytes. */
export async function signMessage(text) {
  const f = state.wallet?.features["solana:signMessage"];
  if (!f) throw new Error("This wallet can't sign messages");
  const [out] = await f.signMessage({ account: state.account, message: new TextEncoder().encode(text) });
  return out.signature;
}

/** For tests and embedded wallets: register a Wallet Standard wallet object directly. */
export function registerWallet(w) {
  w.__local = true;
  set({ wallets: [...state.wallets.filter((x) => x.name !== w.name), w] });
}

if (typeof window !== "undefined") {
  const api = getWallets();
  const refresh = () => {
    const wallets = api.get().filter(isSolana);
    set({ wallets: [...wallets, ...state.wallets.filter((w) => w.__local)] });
    const last = localStorage.getItem(LAST);
    const w = wallets.find((x) => x.name === last);
    // reconnect silently if the wallet still lists an authorized account
    if (w && !state.account && w.accounts?.[0]) use(w, w.accounts[0]);
  };
  api.on("register", refresh);
  api.on("unregister", refresh);
  refresh();
}
