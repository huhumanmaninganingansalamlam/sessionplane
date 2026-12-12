# Release signing

GitHub attests the build. A separate OpenBao Transit signature binds the
SessionPlane repository, tag, source commit, package filename and SHA-256.
The host signs the reproducible package before a tag is pushed. The release
workflow checks that signature against its independent rebuild before publishing.
The annotated tag transports an artifact signature. It is not a Git GPG or SSH
signature and does not change GitHub's tag verification badge.

## Check the signing host

The release host uses an OpenBao AppRole dedicated to SessionPlane. Check the
host and the repository pin without creating a tag or signing a release.
Run these commands in a trusted checkout with the host operator account.

```sh
set -eu
REPO=huhumanmaninganingansalamlam/sessionplane
pin="$(gh variable get SESSIONPLANE_RELEASE_PUBLIC_KEY --repo "$REPO")"
test -n "$pin"
SESSIONPLANE_RELEASE_PUBLIC_KEY="$pin" node scripts/release-signature.mjs check-host
```

The check signs a random challenge in a separate format. It checks the
result with both the host public key and the supplied repository public key.
The command prints the SHA-256 fingerprint of the DER-encoded public key
(SPKI). It does not change the release, the repository or the running Core.

## Operator setup and recovery

The default signer reads `~/.config/sessionplane/release.cred` with
`systemd-creds --user` only when signing. The encrypted JSON holds the HTTPS
origin (`address`), `namespace`, `mount` (`transit`), `key`
(`sessionplane-release`), `publicKey`, and `auth` with `role_id` and
`secret_id`. To replace a host, provision a fresh SecretID on that host and
encrypt this configuration using the credential name `sessionplane-release`.
Use a private pipe and owner-only permissions. Keep credentials out of Git,
shell history, CI, logs and artifacts. The login destination is part of the
encrypted configuration and cannot be redirected by shell settings.

The non-exportable, non-derived signing key stays in OpenBao. The AppRole
requires a SecretID, issues one-use service tokens with a two-minute lifetime
and has only the following policy, without the default policy.

```hcl
path "transit/sign/sessionplane-release" { capabilities = ["update"] }
```

The host SecretID remains valid until revoked. Revoke the old SecretID on
host retirement or compromise. For an authorized replacement, check the new
host before retiring the old one. After signing key rotation, independently
verify the new fingerprint, update both the host and the Actions repository
variable `SESSIONPLANE_RELEASE_PUBLIC_KEY`, and retain prior public keys to
verify historical releases.

An external signer can be selected with `--sign-tag --external-signer`.
It takes `BAO_ADDR`, `SESSIONPLANE_TRANSIT_KEY`, `SESSIONPLANE_RELEASE_PUBLIC_KEY`,
optional `SESSIONPLANE_TRANSIT_MOUNT`, `BAO_NAMESPACE` and the signing
process's short-lived `BAO_TOKEN` or a local auto-auth agent. It never
loads the default host credential. Use HTTPS or a loopback agent.

## Create a release

Run `npm run release:preflight` for validation alone. For an approved release
on the clean reviewed main commit, run
`node scripts/release-preflight.mjs --sign-tag`. This repeats preflight, asks
Transit to sign the release statement, verifies the signature locally, and
creates one local annotated tag. Review and push that exact tag through the
normal publication procedure. A missing pin or mismatched package stops
publication. Local development, CI and the running Core need no OpenBao access.

The workflow publishes the package, checksum and detached `.tgz.sig` together.
If the host and runner produce different package bytes, compare their Node/npm
versions and source identity. Never replace a published tag.

## Verify before installation

Use the [README](../../README.md) GitHub attestation commands first.
Check the key against a trusted copy of the signing fingerprint before use.
The first SessionPlane Transit key uses Ed25519. Its SHA-256 fingerprint
(SPKI) is `913eb875eef9cf876d1882c111af53b45653f6cf0a608e99f94bee9c30773f4d`.

For releases signed by that key, run the following in the same shell from a
trusted checkout. Refuse a missing or invalid signature.

```sh
set -eu
export SESSIONPLANE_RELEASE_PUBLIC_KEY='fuJKwS/HRiwjpSkx0Ak7OtrzUstuP4KAgWJbrQGhnf8='
gh release download "v$VERSION" --repo "$REPO" --pattern "$PACKAGE.sig"
node scripts/release-signature.mjs verify "$PACKAGE" "v$VERSION" "$(git rev-parse "v$VERSION^{commit}")"
```

Stop on any missing file or verification error. A successful signature verifies
the package, not the live Core. After an approved handover, compare the
installation receipt and installed bytes with that package, and match
`sessplane health --json` to its version, commit and source tree.
