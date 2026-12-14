import { Injectable, type OnModuleInit } from "@nestjs/common";
import * as argon2 from "argon2";
import { randomBytes } from "node:crypto";

/** OWASP Password Storage Cheat Sheet minimum for argon2id: 19 MiB, 2 iterations, 1 lane. */
export const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

/**
 * Password hashing with argon2id.
 *
 * `dummyHash` is a hash of a random value made with the same parameters. Login verifies
 * against it when no account matches, so unknown emails take as long as known ones.
 */
@Injectable()
export class PasswordService implements OnModuleInit {
  private dummy: string | null = null;

  async onModuleInit(): Promise<void> {
    await this.dummyHash();
  }

  hash(password: string): Promise<string> {
    return argon2.hash(password, ARGON2_OPTIONS);
  }

  /** Returns false for a wrong password and for a stored hash argon2 can't parse. */
  async verify(storedHash: string, password: string): Promise<boolean> {
    try {
      return await argon2.verify(storedHash, password);
    } catch {
      return false;
    }
  }

  /** True when the stored hash uses weaker or different parameters than ARGON2_OPTIONS. */
  needsRehash(storedHash: string): boolean {
    try {
      return argon2.needsRehash(storedHash, ARGON2_OPTIONS);
    } catch {
      return true;
    }
  }

  async dummyHash(): Promise<string> {
    this.dummy ??= await this.hash(randomBytes(32).toString("base64url"));
    return this.dummy;
  }
}
