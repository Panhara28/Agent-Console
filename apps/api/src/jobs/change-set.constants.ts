/** A change set holds up to MAX_CHANGE_TOTAL_BYTES (1 MB) of text, which JSON escaping can double. */
export const CHANGE_SET_BODY_LIMIT = "2mb";

const CHANGE_SET_PATH = /^\/internal\/jobs\/[0-9a-f-]{36}\/change-set$/;

/** The one route whose JSON body may be larger than JSON_BODY_LIMIT. */
export function isChangeSetRequest(req: {
  method?: string;
  url?: string;
  headers?: Record<string, string | string[] | undefined>;
}): boolean {
  // Only JSON, like the general parser: the large limit isn't for any other kind of body.
  const type = req.headers?.["content-type"];
  return (
    req.method === "POST" &&
    typeof type === "string" &&
    /^application\/json\s*(;|$)/i.test(type) &&
    CHANGE_SET_PATH.test(req.url?.split("?", 1)[0] ?? "")
  );
}
