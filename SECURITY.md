# Security policy

`@viewportai/daemon` runs agents on your machines and carries their sessions over an end-to-end encrypted channel
(Noise IK / IKpsk1 on WebCrypto, see [the wire protocol](docs/reference/wire-protocol.mdx)). We treat flaws in
pairing, the channel, relay registration, local socket auth and approvals as security issues.

## Reporting a vulnerability

Please do not open a public issue.

Report it privately through GitHub: open the **Security** tab of
[github.com/viewportai/daemon](https://github.com/viewportai/daemon/security) and choose **Report a vulnerability**.
If you can't use GitHub, email **hello@getviewport.com** with "security" in the subject.

Include what you can: the affected version or commit, a description, steps or a proof of concept, and the impact
you see. We acknowledge reports within 3 business days and keep you updated until a fix ships. We credit
reporters in the release notes unless you prefer otherwise.

## Supported versions

Security fixes land on the latest minor release. `0.31.0` and earlier on npm are the previous codebase, with the
pre-rebuild protocol, and are not supported.

## Scope

In scope: this package (supervisor, runners, local socket, channel, pairing, relay client) and the wire protocol it
specifies. The relay server has its own repository and policy. Out of scope for v1, by design: hiding metadata
(hub ids, sizes, timing) from a relay operator.
