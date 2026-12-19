import { DEFAULT_API_URL, parseApiUrl } from "@/lib/env";

describe("parseApiUrl", () => {
  it("defaults to the local API", () => {
    expect(parseApiUrl(undefined)).toBe(DEFAULT_API_URL);
    expect(parseApiUrl("")).toBe(DEFAULT_API_URL);
  });

  it("accepts an https origin, and http only on this machine", () => {
    expect(parseApiUrl("https://api.example.com")).toBe("https://api.example.com");
    expect(parseApiUrl("http://127.0.0.1:4100")).toBe("http://127.0.0.1:4100");
    expect(() => parseApiUrl("http://api.example.com")).toThrow();
  });

  it("refuses anything but a bare origin", () => {
    expect(() => parseApiUrl("https://api.example.com/")).toThrow();
    expect(() => parseApiUrl("https://api.example.com/v1")).toThrow();
    expect(() => parseApiUrl("https://a.example.com; script-src *")).toThrow();
  });
});
