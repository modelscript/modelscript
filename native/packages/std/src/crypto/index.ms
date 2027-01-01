// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC cryptographic primitives barrel (`@modelscript/std/crypto`):
// SHA-256 / SHA-512 (FIPS 180-4), HMAC-SHA256 (RFC 2104 / RFC 4231), HKDF-SHA256 (RFC 5869),
// PBKDF2-HMAC-SHA256 (RFC 2898 / RFC 8018), ChaCha20-Poly1305 AEAD (RFC 8439),
// constant-time helpers, SecretBytes, UUID (RFC 9562),
// AES-128/256 & AES-256-GCM (FIPS 197 / NIST SP 800-38D), BLAKE3, X25519 (RFC 7748),
// Ed25519 (RFC 8032), SHA3-256 / SHA3-512 (FIPS 202), scrypt (RFC 7914), Argon2id (RFC 9106),
// PEM (RFC 7468), ASN.1 DER / X.509 certificate parsing (RFC 5280),
// JWT / JWS HS256 & EdDSA (RFC 7515 / RFC 7519 / RFC 8037), and optional OpenSSL FFI.
export { constantTimeEqual, ctSelectU32, memZeroize, secureZeroBytes } from "./subtle";
export { SecretBytes } from "./secret";
export { Sha256, paddedBlockLen, sha256, sha256Hex, sha256View } from "./sha256";
export { Sha512, sha512, sha512Hex } from "./sha512";
export {
  SHA3_256_DIGEST_SIZE,
  SHA3_256_RATE,
  SHA3_512_DIGEST_SIZE,
  SHA3_512_RATE,
  Sha3_256,
  Sha3_512,
  sha3_256,
  sha3_256Hex,
  sha3_512,
  sha3_512Hex,
} from "./sha3";
export { Blake3, blake3, blake3Hex } from "./blake3";
export { HmacSha256, hmacSha256, hmacSha256Hex, hmacSha256View } from "./hmac";
export { HkdfSha256, hkdfExpandSha256, hkdfExtractSha256, hkdfSha256, pbkdf2HmacSha256 } from "./hkdf";
export { argon2id, scrypt } from "./kdf";
export { chacha20Block, chacha20Xor } from "./chacha20";
export { poly1305Mac } from "./poly1305";
export { ChaCha20Poly1305, chacha20Poly1305Open, chacha20Poly1305Seal } from "./aead";
export {
  Aes128Gcm,
  Aes256Gcm,
  aes128GcmOpen,
  aes128GcmSeal,
  aes256GcmOpen,
  aes256GcmSeal,
  aesDecryptBlock,
  aesEncryptBlock,
} from "./aes";
export { x25519, x25519Base } from "./x25519";
export {
  ED25519_PUBLIC_KEY_SIZE,
  ED25519_SEED_SIZE,
  ED25519_SIGNATURE_SIZE,
  Ed25519Keypair,
  ed25519PublicKey,
  ed25519Sign,
  ed25519Verify,
} from "./ed25519";
export { PemBlock, encodePem, parsePem } from "./pem";
export {
  DerTag,
  DerValue,
  X509Cert,
  parseDer,
  parseX509Der,
  parseX509Pem,
  parseX509PemBundle,
  parseX509TimeUnix,
  loadSystemCaRoots,
  verifyX509AgainstBundle,
  verifyX509Chain,
  verifyX509EcdsaP256,
  verifyX509Ed25519,
  verifyX509Hostname,
  verifyX509RsaPssSha256,
  verifyX509RsaSha256,
  verifyX509Signature,
  verifyX509Validity,
} from "./x509";
export {
  decodeEcdsaDerSig,
  encodeEcdsaDerSig,
  p256PublicKeyFromPrivate,
  p256SignDeterministic,
  p256Verify,
} from "./p256";
export {
  RsaPublicKey,
  mgf1Sha256,
  parseRsaPublicKeyDer,
  rsaModPowBe,
  rsaVerifyPkcs1v15Sha256,
  rsaVerifyPssSha256,
} from "./rsa";
export {
  JwtHeader,
  JwtToken,
  jwtCheckExpiry,
  jwtDecodeUnverified,
  jwtSignEdDsa,
  jwtSignHs256,
  jwtVerifyEdDsa,
  jwtVerifyHs256,
} from "./jwt";
export {
  OPENSSL_LIB_LINUX_SO11,
  OPENSSL_LIB_LINUX_SO3,
  OPENSSL_LIB_MACOS_DYLIB,
  OPENSSL_RTLD_LAZY,
  OpenSslFfi,
  OpenSslKeyKind,
  loadOpenSslFfi,
  openSslDlclose,
  openSslDlopen,
  openSslEvpDigestSign,
  openSslEvpDigestSignInit,
  openSslEvpDigestVerify,
  openSslEvpDigestVerifyInit,
  openSslEvpMdCtxFree,
  openSslEvpMdCtxNew,
  openSslEvpPkeyFree,
  openSslEvpSha256,
  openSslFindSymbol,
  openSslIsAvailable,
  openSslVersionNum,
  openSslX509ReqFree,
  openSslX509ReqNew,
  openSslX509ReqSign,
} from "./openssl-ffi";
export { Uuid } from "./uuid";
export {
  TotpAlgorithm,
  TotpConfig,
  buildOtpAuthUri,
  generateHotp,
  generateTotp,
  verifyTotp,
} from "./totp";
export {
  WebAuthnAuthData,
  extractCoseP256PublicKey,
  parseAuthenticatorData,
  verifyWebAuthnP256Assertion,
} from "./webauthn";
