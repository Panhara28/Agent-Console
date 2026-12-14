import * as argon2 from "argon2";
import { PasswordService } from "./password.service";

describe("PasswordService", () => {
  const service = new PasswordService();

  it("hashes with argon2id m=19456, t=2, p=1", async () => {
    const hash = await service.hash("correct horse battery staple");
    expect(hash.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
  });

  it("verifies the right password and rejects a wrong one", async () => {
    const hash = await service.hash("correct horse battery staple");
    await expect(service.verify(hash, "correct horse battery staple")).resolves.toBe(true);
    await expect(service.verify(hash, "Correct horse battery staple")).resolves.toBe(false);
  });

  it("returns false for a malformed stored hash instead of throwing", async () => {
    await expect(service.verify("not-a-hash", "anything")).resolves.toBe(false);
  });

  it("flags hashes made with weaker parameters for rehashing", async () => {
    const weak = await argon2.hash("pw", { type: argon2.argon2id, timeCost: 1, memoryCost: 8192 });
    expect(service.needsRehash(weak)).toBe(true);
    expect(service.needsRehash(await service.hash("pw"))).toBe(false);
    expect(service.needsRehash("garbage")).toBe(true);
  });

  it("prepares one dummy hash at startup, with the same parameters", async () => {
    const fresh = new PasswordService();
    await fresh.onModuleInit();
    const dummy = await fresh.dummyHash();
    expect(dummy.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
    await expect(fresh.dummyHash()).resolves.toBe(dummy);
    await expect(fresh.verify(dummy, "")).resolves.toBe(false);
  });
});
