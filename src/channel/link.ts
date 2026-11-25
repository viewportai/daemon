import { DaemonError } from "../errors.js";
import { OfferId, PeerName } from "../protocol/common.js";
import { fromBase64Url, toBase64Url } from "./bytes.js";
import { hkdfText, isCanonicalX25519 } from "./crypto.js";

/** Everything a viewer needs to pair, carried in a link's URL fragment (wire 5.2). */
export interface PairLink {
  /** Raw 32-byte X25519 public key of the daemon (`k`). */
  daemonPublicKey: Uint8Array;
  offerId: string;
  /** 32-byte offer secret (`s`). */
  secret: Uint8Array;
  relayUrl?: string;
  /** Viewer relay token (`t`): an operator credential, grants no daemon access. */
  relayToken?: string;
  directUrl?: string;
  name?: string;
}

/** Default base for pair links: the local Console (wire 5.2). */
export const DEFAULT_CONSOLE_PAIR_URL = "http://127.0.0.1:7071/pair";

const invalid = (message: string): DaemonError => new DaemonError("daemon.invalid_pair_link", message);
const WS_URL = /^wss?:\/\/[^\s#]+$/;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/; // RFC 7230 tchar

const hasUserinfo = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    return parsed.username !== "" || parsed.password !== "";
  } catch {
    return true;
  }
};

function validate(link: PairLink): void {
  if (!isCanonicalX25519(link.daemonPublicKey)) throw invalid("k must be a canonical 32-byte X25519 public key.");
  if (link.secret.byteLength !== 32) throw invalid("s must be 32 bytes.");
  if (!OfferId.safeParse(link.offerId).success) throw invalid("o must be an off_<ulid> offer id.");
  if (!link.relayUrl && !link.directUrl) throw invalid("A link needs at least one target: r or d.");
  if (link.relayUrl !== undefined && !WS_URL.test(link.relayUrl)) throw invalid("r must be a ws:// or wss:// URL.");
  if (link.directUrl !== undefined && !WS_URL.test(link.directUrl)) throw invalid("d must be a ws:// or wss:// URL.");
  if ([link.relayUrl, link.directUrl].some((u) => u !== undefined && hasUserinfo(u)))
    throw invalid("r and d must be ws:// or wss:// URLs without credentials.");
  if (link.name !== undefined && !PeerName.safeParse(link.name).success)
    throw invalid("n must be at most 128 characters with no control or bidi characters.");
  if (link.relayToken !== undefined && !link.relayUrl) throw invalid("t is only meaningful with r.");
  if (link.relayToken !== undefined && !TOKEN.test(link.relayToken))
    throw invalid("t must be RFC 7230 token characters.");
}

/** `<base>#v=1&k=..&o=..&s=..&r=..&t=..&d=..&n=..`. Values are percent-encoded. */
export function encodePairLink(link: PairLink, base: string = DEFAULT_CONSOLE_PAIR_URL): string {
  validate(link);
  const params: [string, string | undefined][] = [
    ["v", "1"],
    ["k", toBase64Url(link.daemonPublicKey)],
    ["o", link.offerId],
    ["s", toBase64Url(link.secret)],
    ["r", link.relayUrl],
    ["t", link.relayToken],
    ["d", link.directUrl],
    ["n", link.name],
  ];
  const fragment = params
    .filter((p): p is [string, string] => p[1] !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  return `${base.split("#")[0]}#${fragment}`;
}

/** Accepts a full link, or just its fragment (`#v=1&...`, as `location.hash` gives it). */
export function decodePairLink(input: string): PairLink {
  const hash = input.includes("#") ? input.slice(input.indexOf("#") + 1) : input;
  const params = new Map<string, string>();
  for (const part of hash.split("&")) {
    if (part === "") continue;
    const eq = part.indexOf("=");
    if (eq < 0) throw invalid(`Malformed parameter ${JSON.stringify(part)}.`);
    const key = part.slice(0, eq);
    if (params.has(key)) throw invalid(`Duplicate parameter ${key}.`);
    try {
      params.set(key, decodeURIComponent(part.slice(eq + 1)));
    } catch {
      throw invalid(`Parameter ${key} is not percent-encoded correctly.`);
    }
  }
  if (params.get("v") !== "1") throw invalid("Unsupported link version; expected v=1.");
  const bytes = (key: string): Uint8Array => {
    const value = params.get(key);
    if (value === undefined) throw invalid(`Missing ${key}.`);
    try {
      return fromBase64Url(value);
    } catch {
      throw invalid(`${key} is not base64url.`);
    }
  };
  const optional = (key: string): Record<string, string> => {
    const value = params.get(key);
    return value === undefined ? {} : { [key]: value };
  };
  const { r, t, d, n } = { ...optional("r"), ...optional("t"), ...optional("d"), ...optional("n") };
  const link: PairLink = {
    daemonPublicKey: bytes("k"),
    offerId: params.get("o") ?? "",
    secret: bytes("s"),
    ...(r === undefined ? {} : { relayUrl: r }),
    ...(t === undefined ? {} : { relayToken: t }),
    ...(d === undefined ? {} : { directUrl: d }),
    ...(n === undefined ? {} : { name: n }),
  };
  validate(link);
  return link;
}

/** `psk = HKDF-SHA256(ikm = secret, salt = "viewport.daemon/v1 pair", info = offer_id, 32)` (wire 5.3). */
export const derivePairPsk = (secret: Uint8Array, offerId: string): Promise<Uint8Array> =>
  hkdfText(secret, "viewport.daemon/v1 pair", offerId, 32);
