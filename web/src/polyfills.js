// Anchor and web3.js expect Node's Buffer. Imported first in main.jsx.
import { Buffer } from "buffer";

globalThis.Buffer ??= Buffer;
