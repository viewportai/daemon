import { utf8 } from "./bytes.js";
import { hkdfSha256 } from "./crypto.js";

const SAS_INFO = utf8.encode("viewport.daemon/v1 sas");

/**
 * The 6 digit confirmation code both sides can show after a pair handshake (wire 5.3):
 * `uint32_be(HKDF-SHA256(ikm = h, salt = empty, info = "viewport.daemon/v1 sas", L = 4)) mod 10^6`.
 */
export async function sasCode(handshakeHash: Uint8Array): Promise<string> {
  const okm = await hkdfSha256(handshakeHash, new Uint8Array(0), SAS_INFO, 4);
  const value = new DataView(okm.buffer, okm.byteOffset, 4).getUint32(0, false);
  return String(value % 1_000_000).padStart(6, "0");
}
