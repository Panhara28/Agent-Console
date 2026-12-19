import { z } from "zod";

const LOCAL_HOSTS = ["localhost", "127.0.0.1"];
export const DEFAULT_API_URL = "http://localhost:4000";

const apiUrlSchema = z
  .url()
  .refine((value) => new URL(value).origin === value, "must be a bare origin, with no path")
  .refine((value) => {
    const { protocol, hostname } = new URL(value);
    return protocol === "https:" || (protocol === "http:" && LOCAL_HOSTS.includes(hostname));
  }, "must use https:// unless it is on this machine");

/** The API's origin. Unset means the local development API. */
export function parseApiUrl(value: string | undefined): string {
  return apiUrlSchema.parse(value || DEFAULT_API_URL);
}

// Written out in full so that Next.js can inline it into the browser bundle.
export const API_URL = parseApiUrl(process.env.NEXT_PUBLIC_API_URL);
