import { z } from "zod";
import { IdSchema } from "./ids";
import { EmailSchema, NewPasswordSchema, RoleSchema } from "./auth";

/** Path parameter for /users/:id. User ids are uuid v7. */
export const UserIdParamSchema = IdSchema;

/** What the API returns about a user. Never includes the password hash. */
export const UserSummarySchema = z
  .object({
    id: z.string(),
    email: z.string(),
    role: RoleSchema,
    disabledAt: z.string().nullable(),
    createdAt: z.string(),
  })
  .strict();
export type UserSummary = z.infer<typeof UserSummarySchema>;

export const USER_STATUSES = ["active", "disabled"] as const;

/** Admin user listing: oldest first (uuid v7 order), paged by an exclusive id cursor. */
export const UserListQuerySchema = z
  .object({
    cursor: IdSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    role: RoleSchema.optional(),
    status: z.enum(USER_STATUSES).optional(),
  })
  .strict();
export type UserListQuery = z.infer<typeof UserListQuerySchema>;

export const UserPageSchema = z
  .object({
    items: z.array(UserSummarySchema),
    nextCursor: z.string().nullable(),
  })
  .strict();
export type UserPage = z.infer<typeof UserPageSchema>;

/** Admin creates a user with an initial password, handed over outside the app. */
export const CreateUserRequestSchema = z
  .object({
    email: EmailSchema,
    role: RoleSchema,
    password: NewPasswordSchema,
  })
  .strict();
export type CreateUserRequest = z.infer<typeof CreateUserRequestSchema>;

export const ChangeRoleRequestSchema = z.object({ role: RoleSchema }).strict();
export type ChangeRoleRequest = z.infer<typeof ChangeRoleRequestSchema>;
