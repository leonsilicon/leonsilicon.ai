import { Buffer } from "node:buffer";
import { webcrypto } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeRecoveryKey, keys, secretStore, selfSigningName } from "#__tests__/vectors";
import {
  canonicalJson,
  checkRecoveryKey,
  decodeRecoveryKey,
  decryptSecret,
  signDeviceKeys,
} from "#verification";

test("decodes Matrix's base58 recovery key and validates its length, prefix and parity", () => {
  const key = Buffer.alloc(32, 105);
  const valid = encodeRecoveryKey(key);
  assert.deepEqual(decodeRecoveryKey(valid), key);
  assert.deepEqual(decodeRecoveryKey(`\n ${valid.slice(0, 8)}  ${valid.slice(8)}\t`), key);
  for (const malformed of [
    "",
    valid.slice(1),
    `${valid}1`,
    `0${valid.slice(1)}`,
    `1${valid.slice(1)}`,
    encodeRecoveryKey(key, 0x8a),
    encodeRecoveryKey(key, 0x8b, 1),
  ]) {
    assert.throws(() => decodeRecoveryKey(malformed), /Invalid recovery key format/);
  }
});

test("checks an independently encrypted secret store and authenticates each secret", async () => {
  const fixture = secretStore();
  const key = decodeRecoveryKey(fixture.recovery);
  await checkRecoveryKey(key, fixture.metadata);
  await assert.rejects(checkRecoveryKey(Buffer.alloc(32), fixture.metadata), /does not match/);
  await assert.rejects(
    checkRecoveryKey(key, { ...fixture.metadata, mac: undefined }),
    /invalid recovery data/,
  );
  assert.deepEqual(
    await decryptSecret(key, selfSigningName, fixture.signedSecret),
    fixture.selfSeed,
  );
  await assert.rejects(
    decryptSecret(key, "wrong secret name", fixture.signedSecret),
    /invalid recovery data/,
  );
  await assert.rejects(
    decryptSecret(key, selfSigningName, {
      ...fixture.signedSecret,
      mac: Buffer.alloc(32).toString("base64"),
    }),
    /invalid recovery data/,
  );
});

test("canonical JSON handles integer-like object keys and sorts Unicode by code point", () => {
  assert.equal(
    canonicalJson({ "2": "two", "11": "eleven", 𐀀: 4, "\ue000": [null, -0, true] }),
    '{"11":"eleven","2":"two","\ue000":[null,0,true],"𐀀":4}',
  );
  assert.throws(() => canonicalJson({ fractional: 1.5 }), /cannot be signed/);
  assert.throws(() => canonicalJson({ tooLarge: 2 ** 53 }), /cannot be signed/);
});

test("verifies the device signature against independently specified canonical bytes and signing key", async () => {
  const fixture = secretStore();
  const signed = signDeviceKeys(keys, fixture.selfSeed);
  const publicKey = Buffer.from(
    fixture.selfSigning.publicKey.export({ format: "jwk" }).x!,
    "base64url",
  );
  const keyId = `ed25519:${publicKey.toString("base64").replace(/=+$/, "")}`;
  const signature = signed.signatures[keys.user_id]![keyId]!;
  assert.ok(!signature.includes("="));
  assert.equal(signed.unsigned, undefined);
  assert.equal(signed.signatures[keys.user_id]!["ed25519:JAWS"], "original-device-signature");
  const verifier = await webcrypto.subtle.importKey("raw", publicKey, "Ed25519", false, ["verify"]);
  const canonicalBytes = new TextEncoder().encode(
    '{"algorithms":["m.olm.v1.curve25519-aes-sha2","m.megolm.v1.aes-sha2"],"device_id":"JAWS","keys":{"curve25519:JAWS":"curve25519-public-key","ed25519:JAWS":"ed25519-public-key"},"user_id":"@owner:beeper.test"}',
  );
  assert.equal(
    await webcrypto.subtle.verify(
      "Ed25519",
      verifier,
      Buffer.from(signature, "base64"),
      canonicalBytes,
    ),
    true,
  );
});
