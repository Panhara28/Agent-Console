const dateTime = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" });

export const formatDateTime = (iso: string) => dateTime.format(new Date(iso));
export const formatUsd = (usd: number) => `$${usd.toFixed(2)}`;
/** "security_review" as "security review". */
export const words = (value: string) => value.replaceAll("_", " ");
