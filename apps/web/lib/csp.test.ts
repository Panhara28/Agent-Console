import { contentSecurityPolicy } from "@/lib/csp";

describe("contentSecurityPolicy", () => {
  it("allows scripts only by nonce, with no eval or inline scripts in production", () => {
    const policy = contentSecurityPolicy("abc", false, "https://api.example.com");
    expect(policy).toContain("script-src 'self' 'nonce-abc' 'strict-dynamic';");
    expect(policy).not.toContain("unsafe-eval");
    expect(policy).toContain("connect-src 'self' https://api.example.com;");
    expect(policy).toContain("frame-ancestors 'none'");
  });

  it("allows eval in development", () => {
    expect(contentSecurityPolicy("abc", true, "http://localhost:4000")).toContain("'unsafe-eval'");
  });
});
