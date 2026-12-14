export const siteConfig = {
  name: "Agent Console",
  description: "Run Claude development agents with buttons instead of chat.",
} as const;

/** Builds a browser tab title, e.g. pageTitle("Runs") -> "Runs · Agent Console". */
export function pageTitle(page?: string): string {
  const trimmed = page?.trim();
  return trimmed ? `${trimmed} · ${siteConfig.name}` : siteConfig.name;
}
