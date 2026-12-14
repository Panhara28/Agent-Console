import { HealthResponseSchema } from "@agent-console/shared";
import { HealthController } from "./health.controller";

describe("HealthController", () => {
  it("returns an ok status that matches the shared schema", () => {
    const body = new HealthController().check();
    expect(HealthResponseSchema.parse(body)).toEqual({ status: "ok" });
  });
});
