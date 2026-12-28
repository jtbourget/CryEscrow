// Report signing: ed25519 over the exact JSON body, the same scheme as Solana wallet message
// signatures. Publish the verifier's public key so anyone can check a report.
import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";

/** Load the verifier key: a Solana keypair JSON file (64-byte array) or a base58 secret. */
export function loadSigner(env) {
  let secret;
  if (env.VERIFIER_KEYPAIR) secret = Uint8Array.from(JSON.parse(readFileSync(env.VERIFIER_KEYPAIR, "utf8")));
  else if (env.VERIFIER_SECRET) secret = bs58.decode(env.VERIFIER_SECRET);
  else throw new Error("Set VERIFIER_KEYPAIR (path to a keypair JSON used only to sign reports)");
  const seed = secret.slice(0, 32);
  const publicKey = bs58.encode(ed25519.getPublicKey(seed));
  return {
    publicKey,
    sign: (text) => bs58.encode(ed25519.sign(new TextEncoder().encode(text), seed)),
  };
}

export function verifyReport(report, expectedSigner) {
  const { signer, signature, ...body } = report;
  if (expectedSigner && signer !== expectedSigner) return false;
  try {
    return ed25519.verify(bs58.decode(signature), new TextEncoder().encode(JSON.stringify(body)), bs58.decode(signer));
  } catch {
    return false;
  }
}
