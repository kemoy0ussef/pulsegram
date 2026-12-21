import {
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";

import type { ResolvedPulsegramConfig } from "./types.js";

const SCRYPT_PREFIX = "scrypt";
const SALT_BYTES = 16;
const KEY_BYTES = 64;
const HEX_REGEX = /^[0-9a-f]+$/iu;

/**
 * Hashes a plaintext registration password using scrypt with a random salt.
 * Output format: `scrypt$<saltHex>$<hashHex>`
 */
export const hashPassword = (plaintext: string): string => {
  const salt = randomBytes(SALT_BYTES);
  const derived = scryptSync(plaintext, salt, KEY_BYTES);
  return `${SCRYPT_PREFIX}$${salt.toString("hex")}$${derived.toString("hex")}`;
};

/**
 * Returns true if the given value matches the `scrypt$<saltHex>$<hashHex>` format.
 */
export const isPasswordHash = (value: string): boolean => {
  const parts = value.split("$");
  if (parts.length !== 3) {
    return false;
  }
  const [prefix, saltHex, hashHex] = parts;
  return (
    prefix === SCRYPT_PREFIX &&
    saltHex !== undefined &&
    hashHex !== undefined &&
    saltHex.length === SALT_BYTES * 2 &&
    hashHex.length === KEY_BYTES * 2 &&
    HEX_REGEX.test(saltHex) &&
    HEX_REGEX.test(hashHex)
  );
};

/**
 * Verifies a plaintext candidate against a stored scrypt password hash using
 * constant-time comparison.
 */
export const verifyPasswordHash = (
  plaintext: string,
  storedHash: string
): boolean => {
  if (!isPasswordHash(storedHash)) {
    return false;
  }
  const [, saltHex = "", hashHex = ""] = storedHash.split("$");
  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(hashHex, "hex");
  const derived = scryptSync(plaintext, salt, expected.byteLength);
  if (derived.byteLength !== expected.byteLength) {
    return false;
  }
  return timingSafeEqual(derived, expected);
};

/**
 * Verifies a plaintext candidate against an expected plaintext password using
 * SHA-256 digests and constant-time comparison.
 */
export const verifyPlaintextPassword = (
  plaintext: string,
  expectedPlaintext: string
): boolean => {
  const actualDigest = createHash("sha256").update(plaintext, "utf-8").digest();
  const expectedDigest = createHash("sha256")
    .update(expectedPlaintext, "utf-8")
    .digest();
  return timingSafeEqual(actualDigest, expectedDigest);
};

/**
 * Returns true if either a plaintext override password or a stored hash is configured.
 */
export const hasRegistrationPassword = (
  config: Pick<
    ResolvedPulsegramConfig,
    "registrationPassword" | "registrationPasswordHash"
  >
): boolean =>
  (config.registrationPassword !== undefined &&
    config.registrationPassword.length > 0) ||
  (config.registrationPasswordHash !== undefined &&
    config.registrationPasswordHash.length > 0);

/**
 * Verifies a candidate password against resolved configuration.
 * Precedence: plaintext override (env/explicit) > stored scrypt hash.
 */
export const verifyRegistrationPassword = (
  candidate: string,
  config: Pick<
    ResolvedPulsegramConfig,
    "registrationPassword" | "registrationPasswordHash"
  >
): boolean => {
  if (candidate.length === 0) {
    return false;
  }
  if (
    config.registrationPassword !== undefined &&
    config.registrationPassword.length > 0
  ) {
    return verifyPlaintextPassword(candidate, config.registrationPassword);
  }
  if (
    config.registrationPasswordHash !== undefined &&
    config.registrationPasswordHash.length > 0
  ) {
    return verifyPasswordHash(candidate, config.registrationPasswordHash);
  }
  return false;
};
