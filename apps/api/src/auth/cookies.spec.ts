import type { HttpCookieOptions, HttpResponse } from "../common/http";
import { clearSessionCookies, setSessionCookies } from "./cookies";

function fakeResponse() {
  const cookies: [string, string, HttpCookieOptions][] = [];
  const res: HttpResponse = {
    cookie: (name, value, options) => cookies.push([name, value, options]),
    setHeader: () => undefined,
    status: () => undefined,
  };
  return { res, cookies };
}

const secure = { httpOnly: true, secure: true, sameSite: "strict", path: "/" };

describe("session cookies", () => {
  it("sets both __Host- cookies with fixed attributes and their own lifetimes", () => {
    const { res, cookies } = fakeResponse();
    setSessionCookies(res, {
      accessToken: "at",
      refreshToken: "rt",
      accessMaxAgeMs: 900_000,
      refreshMaxAgeMs: 604_800_000,
    });
    expect(cookies).toEqual([
      ["__Host-ac_at", "at", { ...secure, maxAge: 900_000 }],
      ["__Host-ac_rt", "rt", { ...secure, maxAge: 604_800_000 }],
    ]);
  });

  it("never sets a negative lifetime", () => {
    const { res, cookies } = fakeResponse();
    setSessionCookies(res, {
      accessToken: "a",
      refreshToken: "r",
      accessMaxAgeMs: -5,
      refreshMaxAgeMs: 1,
    });
    expect(cookies[0]?.[2].maxAge).toBe(0);
  });

  it("clears both cookies with the same attributes and Max-Age 0", () => {
    const { res, cookies } = fakeResponse();
    clearSessionCookies(res);
    expect(cookies).toEqual([
      ["__Host-ac_at", "", { ...secure, maxAge: 0 }],
      ["__Host-ac_rt", "", { ...secure, maxAge: 0 }],
    ]);
  });
});
