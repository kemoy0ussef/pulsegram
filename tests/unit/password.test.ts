import { describe, expect, it } from "vitest";

import {
  hashPassword,
  hasRegistrationPassword,
  isPasswordHash,
  verifyPasswordHash,
  verifyPlaintextPassword,
  verifyRegistrationPassword,
} from "../../src/core/password.js";

describe("registration password hashing and verification", () => {
  it("hashes passwords with scrypt and unique salts", () => {
    const h1 = hashPassword("super-secret");
    const h2 = hashPassword("super-secret");

    expect(isPasswordHash(h1)).toBe(true);
    expect(isPasswordHash(h2)).toBe(true);
    expect(h1).not.toBe(h2);
    expect(h1).not.toContain("super-secret");

    expect(verifyPasswordHash("super-secret", h1)).toBe(true);
    expect(verifyPasswordHash("super-secret", h2)).toBe(true);
    expect(verifyPasswordHash("wrong-password", h1)).toBe(false);
    expect(verifyPasswordHash("super-secret", "not-a-valid-hash")).toBe(false);
  });

  it("verifies plaintext passwords and respects precedence", () => {
    expect(verifyPlaintextPassword("abc123", "abc123")).toBe(true);
    expect(verifyPlaintextPassword("abc124", "abc123")).toBe(false);

    const storedHash = hashPassword("stored-pw");
    expect(
      hasRegistrationPassword({
        registrationPassword: undefined,
        registrationPasswordHash: undefined,
      })
    ).toBe(false);
    expect(
      verifyRegistrationPassword("anything", {
        registrationPassword: undefined,
        registrationPasswordHash: undefined,
      })
    ).toBe(false);

    // Hash-only verification
    expect(
      verifyRegistrationPassword("stored-pw", {
        registrationPassword: undefined,
        registrationPasswordHash: storedHash,
      })
    ).toBe(true);

    // Plaintext env override takes precedence over stored hash
    expect(
      verifyRegistrationPassword("env-pw", {
        registrationPassword: "env-pw",
        registrationPasswordHash: storedHash,
      })
    ).toBe(true);
    expect(
      verifyRegistrationPassword("stored-pw", {
        registrationPassword: "env-pw",
        registrationPasswordHash: storedHash,
      })
    ).toBe(false);

    // Empty candidate always rejected
    expect(
      verifyRegistrationPassword("", {
        registrationPassword: "env-pw",
        registrationPasswordHash: storedHash,
      })
    ).toBe(false);
  });
});
