import { readFileSync } from "node:fs";
import { KIT } from "./agent.js";

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), "utf8");

describe("the kit in the image", () => {
  const dockerfile = read("../Dockerfile");
  const files = [...Object.values(KIT.tasks), KIT.systemPrompt, KIT.agents].map((path) =>
    path.replace("/opt/kit/", ""),
  );

  it.each(files)("has %s in the kit folder and in the image's COPY line", (name) => {
    expect(() => read(`../kit/${name}`)).not.toThrow();
    expect(dockerfile).toContain(`apps/sandbox/kit/${name}`);
  });
});
