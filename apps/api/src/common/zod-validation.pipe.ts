import { BadRequestException, type PipeTransform } from "@nestjs/common";
import type { z } from "zod";

/**
 * Validates and transforms input with a zod schema (usually a strict schema from
 * packages/shared). Strict schemas reject unknown keys, which is what ValidationPipe's
 * whitelist + forbidNonWhitelisted gives class-validator DTOs.
 * Errors list paths and messages only, never the submitted values.
 */
export class ZodValidationPipe<T extends z.ZodType> implements PipeTransform<unknown, z.output<T>> {
  constructor(private readonly schema: T) {}

  transform(value: unknown): z.output<T> {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw new BadRequestException({
        statusCode: 400,
        error: "Bad Request",
        message: "Validation failed",
        issues: result.error.issues.map((issue) => ({
          path: issue.path.map(String).join("."),
          code: issue.code,
          message: issue.message,
        })),
      });
    }
    return result.data;
  }
}
