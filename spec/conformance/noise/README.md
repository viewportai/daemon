# Noise test vectors

The two suites `viewport.daemon/v1` uses (wire 4.2), filtered unmodified from published vector files. Our
implementation in `src/channel/noise.ts` must reproduce every ciphertext, and the handshake hash where present.

| File | Suites | Source | Commit | SHA-256 of the full source file |
|---|---|---|---|---|
| `cacophony-ik.json` | `Noise_IK_25519_AESGCM_SHA256`, `Noise_IKpsk1_25519_AESGCM_SHA256` | https://github.com/haskell-cryptography/cacophony `vectors/cacophony.txt` | `8ee9d41e34a1a596cfa3ab12aa4069ff87dc1247` | `3bde7c09a6f349ee11c825c50fcc02649f8f02a47c857a459206b357f9386cae` |
| `snow-ik.json` | `Noise_IK_25519_AESGCM_SHA256` | https://github.com/mcginty/snow `tests/vectors/snow.txt` | `8ac60f51cfe3e010c84f0a454cc575ad9204fa12` | `69da433305fd045f6c9f01b656662a389d022688986fd39fbe7af009cd402fd3` |

Fetched 2026-11-25 with:

```bash
curl -sSfL https://raw.githubusercontent.com/haskell-cryptography/cacophony/8ee9d41e34a1a596cfa3ab12aa4069ff87dc1247/vectors/cacophony.txt
curl -sSfL https://raw.githubusercontent.com/mcginty/snow/8ac60f51cfe3e010c84f0a454cc575ad9204fa12/tests/vectors/snow.txt
```

then filtered to the entries whose `protocol_name` is one of the suites above. The format is the one shared by
cacophony, snow and noise-c: hex keys, `init_*` / `resp_*` fields, and `messages` alternating initiator and
responder after the handshake (Noise IK is two handshake messages, then transport messages).

No vector here was produced by this repository's code.
