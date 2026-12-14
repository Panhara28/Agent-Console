import { BadRequestException } from "@nestjs/common";
import { LoginRequestSchema } from "@agent-console/shared";
import { ZodValidationPipe } from "./zod-validation.pipe";

describe("ZodValidationPipe", () => {
  const pipe = new ZodValidationPipe(LoginRequestSchema);

  it("returns the parsed (normalised) value", () => {
    expect(pipe.transform({ email: " A@Example.com ", password: "pw" })).toEqual({
      email: "a@example.com",
      password: "pw",
    });
  });

  it("rejects unknown keys", () => {
    expect(() => pipe.transform({ email: "a@example.com", password: "pw", role: "admin" })).toThrow(
      BadRequestException,
    );
  });

  it("reports paths and messages but never the submitted values", () => {
    try {
      pipe.transform({ email: "not-an-email", password: "x".repeat(200) });
      throw new Error("expected a validation error");
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      const body = JSON.stringify((err as BadRequestException).getResponse());
      expect(body).toContain('"path":"email"');
      expect(body).toContain('"path":"password"');
      expect(body).not.toContain("not-an-email");
      expect(body).not.toContain("xxxxxxxx");
    }
  });
});
