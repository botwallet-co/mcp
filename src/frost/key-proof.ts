// Proof of Key 1 at wallet creation.
//
// Port of packages/cli-go/solana/frost/keyproof.go
//
// dkg_complete sends the agent's public share A1 together with a Schnorr proof
// that the agent knows the secret share s1 behind it (A1 = s1*G). The proof is
// bound to this one key setup: the session, both public shares and the group
// key are hashed into its challenge, so it is valid nowhere else.
//
//   T = "botwallet/frost/v1/key-proof"           28 ASCII bytes
//       || uint16_be(len(session_id))            2 bytes
//       || session_id                            UTF-8, as dkg_init returned it
//       || A1 || A2 || A || R                    32 bytes each
//   c = SHA-512(T) mod l                         read little-endian
//   z = r + c*s1 mod l                           with R = r*G, r fresh
//   proof = R || z                               64 bytes

import { sha512 } from '@noble/hashes/sha2';
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils';
import { computeGroupKey, generateNonce } from './core.js';
import { bytesToNumberLE, mod, numberToBytesLE, reduceScalar64 } from './scalar.js';
import type { KeyShare, SigningNonce } from './types.js';

const KEY_PROOF_DOMAIN = 'botwallet/frost/v1/key-proof';

/** The proof's challenge c: a hash of the key setup and the nonce commitment R. */
export function keyProofChallenge(
  sessionId: string,
  sharePublic: Uint8Array,
  serverPublic: Uint8Array,
  commitment: Uint8Array,
): Uint8Array {
  const session = utf8ToBytes(sessionId);
  if (session.length === 0 || session.length > 0xffff) {
    throw new Error(`frost: invalid session ID length ${session.length}`);
  }
  return reduceScalar64(sha512(concatBytes(
    utf8ToBytes(KEY_PROOF_DOMAIN),
    Uint8Array.of(session.length >> 8, session.length & 0xff),
    session,
    sharePublic,
    serverPublic,
    computeGroupKey(sharePublic, serverPublic),
    commitment,
  )));
}

/**
 * Prove that this party knows the secret of keyShare, for the key setup
 * sessionId with the server's public share. Returns 64 bytes, safe to send.
 *
 * SECURITY: leave `nonce` out. It is for the interop vectors; using one twice
 * would reveal the key share.
 */
export function proveKeyShare(
  keyShare: KeyShare,
  sessionId: string,
  serverPublic: Uint8Array,
  nonce: SigningNonce = generateNonce(),
): Uint8Array {
  const c = bytesToNumberLE(keyProofChallenge(sessionId, keyShare.public, serverPublic, nonce.commitment));
  const z = mod(bytesToNumberLE(nonce.secret) + c * bytesToNumberLE(keyShare.secret));
  return concatBytes(nonce.commitment, numberToBytesLE(z, 32));
}
