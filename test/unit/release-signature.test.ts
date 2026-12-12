import assert from 'node:assert/strict';
import { constants, generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  releaseStatement, signRelease, signWithAppRole, verifyReleaseSignature,
} from '../../scripts/release-signature.mjs';

const file = 'sessionplane-1.2.3.tgz';
const commit = 'a'.repeat(40);
const digest = 'b'.repeat(64);
const statement = releaseStatement('v1.2.3', commit, file, digest);

test('release signatures bind version, commit, filename and exact tarball bytes', () => {
  const keys = [
    generateKeyPairSync('ed25519'),
    generateKeyPairSync('ec', { namedCurve: 'prime256v1' }),
    generateKeyPairSync('rsa', { modulusLength: 2048 }),
  ];
  for (const { privateKey, publicKey } of keys) {
    const type = publicKey.asymmetricKeyType;
    const pin = publicKey.export({ type: 'spki', format: 'pem' });
    const signer = type === 'rsa'
      ? { key: privateKey, padding: constants.RSA_PKCS1_PSS_PADDING } : privateKey;
    const signature = sign(type === 'ed25519' ? null : 'sha256', statement, signer).toString('base64');
    verifyReleaseSignature(statement, signature, pin);
    for (const other of [
      releaseStatement('v1.2.4', commit, 'sessionplane-1.2.4.tgz', digest),
      releaseStatement('v1.2.3', 'c'.repeat(40), file, digest),
      releaseStatement('v1.2.3', commit, file, 'd'.repeat(64)),
    ]) assert.throws(() => verifyReleaseSignature(other, signature, pin));
    assert.throws(() => verifyReleaseSignature(statement, signature + '!', pin));
    assert.throws(() => verifyReleaseSignature(statement, signature, ''));
  }
  assert.throws(() => releaseStatement('v1.2.4', commit, file, digest));
});

test('Transit signs only the release statement and rejects a different public key or redirect', async t => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const rawKey = (key: typeof publicKey) =>
    Buffer.from(key.export({ format: 'jwk' }).x!, 'base64url').toString('base64');
  const calls: string[] = [];
  let status = 200;
  const server = createServer(async (req, res) => {
    calls.push(req.method + ' ' + req.url);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    assert.deepEqual(body, { input: statement.toString('base64') });
    assert.equal(req.headers['x-vault-namespace'], 'build');
    assert.equal(req.headers['x-vault-token'], 'fixture-only');
    res.writeHead(status, status === 307 ? { location: '/unexpected' } : {});
    const signature = sign(null, statement, privateKey).toString('base64');
    res.end(JSON.stringify({ data: { signature: 'vault:v2:' + signature } }));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const env = { BAO_ADDR: 'http://127.0.0.1:' + address.port, BAO_NAMESPACE: 'build',
    SESSIONPLANE_TRANSIT_MOUNT: 'ops/transit', SESSIONPLANE_TRANSIT_KEY: 'release',
    SESSIONPLANE_RELEASE_PUBLIC_KEY: rawKey(publicKey) };
  const sig = await signRelease(statement, env, 'fixture-only');
  verifyReleaseSignature(statement, sig, env.SESSIONPLANE_RELEASE_PUBLIC_KEY);
  await assert.rejects(signRelease(statement, { ...env,
    SESSIONPLANE_RELEASE_PUBLIC_KEY: rawKey(generateKeyPairSync('ed25519').publicKey) },
    'fixture-only'), /does not match/);
  status = 403;
  await assert.rejects(signRelease(statement, env, 'fixture-only'), /HTTP 403/);
  status = 307;
  await assert.rejects(signRelease(statement, env, 'fixture-only'));
  await assert.rejects(signRelease(statement, { ...env, BAO_ADDR: 'http://invalid.example' }));
  await assert.rejects(signRelease(statement, { ...env, SESSIONPLANE_TRANSIT_KEY: '../other' }));
  assert.deepEqual(calls, Array(4).fill('POST /v1/ops/transit/sign/release'));
});

test('host uses one dedicated AppRole login per signature and keeps its identity on the sealed origin', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const config = {
    address: 'https://signer.example', namespace: 'fixture', mount: 'transit',
    key: 'sessionplane-release', publicKey: publicKey.export({ format: 'pem', type: 'spki' }),
    auth: { role_id: 'test-role', secret_id: 'test-login' },
  };
  let calls = 0;
  let policies = [config.key];
  const request = async (url: string, init: RequestInit) => {
    calls++;
    assert.equal(init.redirect, 'error');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('X-Vault-Namespace'), config.namespace);
    if (url === config.address + '/v1/auth/approle/login') {
      assert.equal(headers.has('X-Vault-Token'), false);
      assert.deepEqual(JSON.parse(String(init.body)), config.auth);
      return Response.json({ auth: { client_token: 'fixture-once', policies } });
    }
    assert.equal(url, config.address + '/v1/transit/sign/sessionplane-release');
    assert.equal(headers.get('X-Vault-Token'), 'fixture-once');
    assert.deepEqual(JSON.parse(String(init.body)), { input: statement.toString('base64') });
    return Response.json({ data: {
      signature: 'vault:v1:' + sign(null, statement, privateKey).toString('base64'),
    } });
  };
  const signature = await signWithAppRole(statement, config, request);
  verifyReleaseSignature(statement, signature, config.publicKey);
  assert.equal(calls, 2);
  policies = ['default', config.key];
  await assert.rejects(signWithAppRole(statement, config, request), /dedicated/);
  await assert.rejects(signWithAppRole(statement, { ...config, address: 'http://bad.example' }, request));
  await assert.rejects(signWithAppRole(statement, { ...config, key: 'other' }, request));
  assert.equal(calls, 3);
  await assert.rejects(signWithAppRole(statement, config, async () =>
    new Response('sensitive fixture', { status: 403 })), /^Error: OpenBao AppRole login failed: HTTP 403$/);
});
