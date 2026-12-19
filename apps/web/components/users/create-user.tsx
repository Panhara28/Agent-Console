"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  CreateUserRequestSchema,
  type CreateUserRequest,
  PASSWORD_MIN_LENGTH,
  RoleSchema,
} from "@agent-console/shared";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, ApiError } from "@/lib/api";

export function CreateUser() {
  const queryClient = useQueryClient();
  const [invalid, setInvalid] = useState(false);
  const create = useMutation({
    mutationFn: (body: CreateUserRequest) => api.post("/users", body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["users"] }),
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const request = CreateUserRequestSchema.safeParse(Object.fromEntries(new FormData(form)));
    setInvalid(!request.success);
    if (request.success) create.mutate(request.data, { onSuccess: () => form.reset() });
  }

  let error = "";
  if (create.isError) {
    error =
      create.error instanceof ApiError && create.error.status === 409
        ? "An account with that email already exists."
        : "Couldn't create the user.";
  }
  if (invalid)
    error = `Enter an email and a password of at least ${PASSWORD_MIN_LENGTH} characters.`;

  return (
    <Card>
      <CardContent>
        <form method="post" onSubmit={submit} className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-2">
            <Label htmlFor="email">Email</Label>
            <Input id="email" name="email" type="email" autoComplete="off" required />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="password">Initial password</Label>
            <Input
              id="password"
              name="password"
              type="password"
              autoComplete="new-password"
              required
            />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="role">Role</Label>
            <select id="role" name="role" className="h-8 rounded-lg border bg-popover px-2 text-sm">
              {RoleSchema.options.map((role) => (
                <option key={role} value={role}>
                  {role}
                </option>
              ))}
            </select>
          </div>
          <Button type="submit" disabled={create.isPending}>
            Create user
          </Button>
          <p className="w-full text-xs text-muted-foreground">
            Hand the password over yourself. It must be changed at the first sign-in.
          </p>
          {error && (
            <p role="alert" className="w-full text-sm text-destructive">
              {error}
            </p>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
