import { createHash, createPublicKey, randomBytes, verify, constants } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const repository = 'huhumanmaninganingansalamlam/sessionplane';

export function releaseStatement(tag, commit, filename, sha256) {
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag) ||
      !/^[a-f0-9]{40}$/.test(commit) || !/^[a-f0-9]{64}$/.test(sha256) ||
      filename !== 'sessionplane-' + tag.slice(1) + '.tgz') {
    throw new Error('Invalid SessionPlane release identity');
  }
  return Buffer.from(JSON.stringify({
    type: 'sessionplane-release-v1', repository, tag, commit, filename, sha256,
  }) + '\n');
}

function trustedKey(publicKey) {
  const text = publicKey?.trim();
  // Transit returns raw base64 for Ed25519 and SPKI PEM for ECDSA/RSA.
  if (/^[A-Za-z0-9+/]{43}=$/.test(text)) {
    return createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519',
      x: Buffer.from(text, 'base64').toString('base64url') }, format: 'jwk' });
  }
  if (!text?.startsWith('-----BEGIN PUBLIC KEY-----')) {
    throw new Error('Set SESSIONPLANE_RELEASE_PUBLIC_KEY to the trusted public key');
  }
  return createPublicKey(text);
}

export function verifyReleaseSignature(statement, signature, publicKey) {
  const key = trustedKey(publicKey);
  const encoded = signature.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw new Error('Invalid release signature');
  const bytes = Buffer.from(encoded, 'base64');
  const type = key.asymmetricKeyType;
  if (!['ed25519', 'ec', 'rsa'].includes(type)) throw new Error('Unsupported signing key');
  const verifier = type === 'rsa'
    ? { key, padding: constants.RSA_PKCS1_PSS_PADDING } : key;
  if (bytes.toString('base64') !== encoded ||
      !verify(type === 'ed25519' ? null : 'sha256', statement, verifier, bytes)) {
    throw new Error('Release signature does not match the approved key and artifact');
  }
}

export async function signRelease(statement, env, token, request = fetch) {
  const base = new URL(env.BAO_ADDR);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
  if ((base.protocol !== 'https:' && !(local && base.protocol === 'http:')) ||
      base.username || base.password || base.search || base.hash) {
    throw new Error('Use an authenticated HTTPS OpenBao address or a loopback agent');
  }
  const mount = env.SESSIONPLANE_TRANSIT_MOUNT ?? 'transit';
  const key = env.SESSIONPLANE_TRANSIT_KEY;
  if (!key || key.includes('/') || [...mount.split('/'), key].some(part =>
    !/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part === '..')) {
    throw new Error('Set a valid Transit mount and SESSIONPLANE_TRANSIT_KEY');
  }
  const publicKey = env.SESSIONPLANE_RELEASE_PUBLIC_KEY;
  trustedKey(publicKey);
  const endpoint = base.href.replace(/\/$/, '') + '/v1/' + mount + '/sign/' + key;
  const response = await request(endpoint, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { 'Content-Type': 'application/json', 'X-Vault-Request': 'true',
      ...(token ? { 'X-Vault-Token': token } : {}),
      ...(env.BAO_NAMESPACE ? { 'X-Vault-Namespace': env.BAO_NAMESPACE } : {}) },
    body: JSON.stringify({ input: statement.toString('base64') }),
  });
  if (!response.ok) throw new Error('OpenBao Transit signing failed: HTTP ' + response.status);
  const { data } = await response.json();
  const signature = /^(?:vault|bao):v[1-9]\d*:([A-Za-z0-9+/]+={0,2})$/.exec(data?.signature)?.[1];
  if (!signature) throw new Error('Missing Transit signature');
  verifyReleaseSignature(statement, signature, publicKey);
  return signature;
}

// Only explicit host signing commands open the user-bound credential. Do not
// mix a host identity with an endpoint from the shell or the checkout.
function readHostCredential() {
  const file = join(homedir(), '.config', 'sessionplane', 'release.cred');
  const result = spawnSync('/usr/bin/systemd-creds', [
    '--user', '--refuse-null', '--name=sessionplane-release', 'decrypt', file, '-',
  ], { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) throw new Error('Cannot open the host release credential');
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error('Invalid host release credential');
  }
}

export async function signWithAppRole(statement, config, request = fetch) {
  const { address, namespace, mount, key, publicKey, auth } = config;
  if (typeof address !== 'string' || !address.startsWith('https://') ||
      new URL(address).origin !== address || mount !== 'transit' ||
      key !== 'sessionplane-release' || !auth?.role_id || !auth?.secret_id) {
    throw new Error('Invalid SessionPlane signing host or identity');
  }
  trustedKey(publicKey);
  const login = await request(address + '/v1/auth/approle/login', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
    headers: { 'Content-Type': 'application/json', 'X-Vault-Request': 'true',
      ...(namespace ? { 'X-Vault-Namespace': namespace } : {}) },
    body: JSON.stringify({ role_id: auth.role_id, secret_id: auth.secret_id }),
  });
  if (!login.ok) throw new Error('OpenBao AppRole login failed: HTTP ' + login.status);
  const { auth: session } = await login.json();
  if (!session?.client_token || session.policies?.length !== 1 || session.policies[0] !== key) {
    throw new Error('Expected the dedicated SessionPlane signing policy');
  }
  return signRelease(statement, {
    BAO_ADDR: address, BAO_NAMESPACE: namespace, SESSIONPLANE_TRANSIT_MOUNT: mount,
    SESSIONPLANE_TRANSIT_KEY: key, SESSIONPLANE_RELEASE_PUBLIC_KEY: publicKey,
  }, session.client_token, request);
}

export async function signHostRelease(statement) {
  return signWithAppRole(statement, readHostCredential());
}

async function checkHostSigner() {
  const config = readHostCredential();
  const statement = Buffer.from(JSON.stringify({
    type: 'sessionplane-transit-self-check-v1', repository, nonce: randomBytes(32).toString('hex'),
  }));
  const signature = await signWithAppRole(statement, config);
  const pin = process.env.SESSIONPLANE_RELEASE_PUBLIC_KEY || config.publicKey;
  verifyReleaseSignature(statement, signature, pin);
  const spki = trustedKey(pin).export({ type: 'spki', format: 'der' });
  console.log(JSON.stringify({ verified: true, key: config.key,
    publicKeySpkiSha256: createHash('sha256').update(spki).digest('hex') }));
}

if (import.meta.main && process.argv[2] === 'check-host') {
  await checkHostSigner();
} else if (import.meta.main) {
  const [mode, file, tag, commit] = process.argv.slice(2);
  if (!['verify', 'verify-tag'].includes(mode) || !file || !tag || !commit) {
    throw new Error('Usage: node scripts/release-signature.mjs verify PACKAGE TAG COMMIT');
  }
  const checksum = createHash('sha256').update(readFileSync(file)).digest('hex');
  const statement = releaseStatement(tag, commit, basename(file), checksum);
  const signature = readFileSync(mode === 'verify-tag' ? 0 : file + '.sig', 'utf8').trim();
  verifyReleaseSignature(statement, signature, process.env.SESSIONPLANE_RELEASE_PUBLIC_KEY);
  if (mode === 'verify-tag') writeFileSync(file + '.sig', signature + '\n', { flag: 'wx' });
  console.log('Verified SessionPlane release', tag, commit, checksum);
}
