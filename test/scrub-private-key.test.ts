import { describe, expect, it } from "bun:test";
import { SecretScrubber } from "../packages/shared/src/domain/scrub.ts";

// Characterization of the private-key scrub (spot 1): BEGIN+END blocks in
// RSA/EC/OPENSSH/DSA/PGP (multi-line) are redacted as one unit.
describe("SecretScrubber private-key blocks", () => {
  const scrubber = () => new SecretScrubber(true, false);

  it("redacts a multi-line RSA private key as one unit", () => {
    const source = [
      "before",
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7",
      "Ac2jC8Xlwmhi9BB4Z7DBHML9A+lsndV38M3hcovhIS2Nl/8CHUUM3",
      "-----END RSA PRIVATE KEY-----",
      "after",
    ].join("\n");
    const out = scrubber().scrubText(source).value;
    expect(out).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7");
    expect(out).toContain("before");
    expect(out).toContain("after");
  });

  it("redacts an OPENSSH private key block", () => {
    const source = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMw\n-----END OPENSSH PRIVATE KEY-----";
    const out = scrubber().scrubText(source).value;
    expect(out).not.toContain("b3BlbnNzaC1rZXktdjE");
  });

  it("redacts an EC private key block", () => {
    const source = "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIEMwBQYDK2VwBCIEI fake\n-----END EC PRIVATE KEY-----";
    const out = scrubber().scrubText(source).value;
    expect(out).not.toContain("fake");
  });

  it("is idempotent on the redacted output", () => {
    const source = "-----BEGIN DSA PRIVATE KEY-----\nAK s d k j f h s d k j f h s\n-----END DSA PRIVATE KEY-----";
    const once = scrubber().scrubText(source).value;
    const twice = scrubber().scrubText(once).value;
    expect(twice).toBe(once);
  });
});
