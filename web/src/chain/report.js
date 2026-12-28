// Verifier reports are ed25519-signed over the exact JSON body (verifier/src/sign.js).
// The app only shows reports signed by the published verifier key.
import { ed25519 } from "@noble/curves/ed25519.js";
import { PublicKey } from "@solana/web3.js";
import { utils } from "@coral-xyz/anchor";

export const VERIFIER_PUBKEY = import.meta.env.VITE_VERIFIER_PUBKEY || "";

export function verifyReport(report, expected = VERIFIER_PUBKEY) {
  if (!report || !expected) return false;
  const { signer, signature, ...body } = report;
  if (signer !== expected) return false;
  try {
    const msg = new TextEncoder().encode(JSON.stringify(body));
    return ed25519.verify(utils.bytes.bs58.decode(signature), msg, new PublicKey(signer).toBytes());
  } catch {
    return false;
  }
}
