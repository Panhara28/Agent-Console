"use client";

import { loadPage } from "@/lib/load-page";
import {
  ChangePasswordRequestSchema,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from "@agent-console/shared";
import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, ApiError } from "@/lib/api";
import { signOut, useMe } from "@/lib/session";

const FIELDS = [
  { name: "currentPassword", label: "Current password", autoComplete: "current-password" },
  { name: "newPassword", label: "New password", autoComplete: "new-password" },
  { name: "confirmPassword", label: "Repeat the new password", autoComplete: "new-password" },
] as const;

function message(error: unknown): string {
  if (error instanceof ApiError && error.status === 403) return "The current password is wrong.";
  if (error instanceof ApiError && error.status === 429)
    return "Too many attempts. Try again later.";
  return "Couldn't change the password. Try again.";
}

export function ChangePasswordForm() {
  const { data: user, error: sessionError } = useMe();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();

  const signedOut = sessionError instanceof ApiError && sessionError.status === 401;
  useEffect(() => {
    if (signedOut) loadPage("/login", true);
  }, [signedOut]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { confirmPassword, ...body } = Object.fromEntries(new FormData(event.currentTarget));
    if (body.newPassword !== confirmPassword) {
      setError("The new passwords don't match.");
      return;
    }
    const request = ChangePasswordRequestSchema.safeParse(body);
    if (!request.success) {
      setError(
        `The new password needs ${PASSWORD_MIN_LENGTH} to ${PASSWORD_MAX_LENGTH} characters and must differ from the current one.`,
      );
      return;
    }
    setPending(true);
    setError(undefined);
    try {
      await api.post("/auth/password", request.data);
      loadPage("/");
    } catch (failure) {
      setError(message(failure));
      setPending(false);
    }
  }

  return (
    <form method="post" noValidate onSubmit={submit} className="flex flex-col gap-4">
      {FIELDS.map((field) => (
        <div key={field.name} className="flex flex-col gap-2">
          <Label htmlFor={field.name}>{field.label}</Label>
          <Input
            id={field.name}
            name={field.name}
            type="password"
            autoComplete={field.autoComplete}
            required
          />
        </div>
      ))}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" disabled={!user || pending}>
        {pending ? "Saving…" : "Change password"}
      </Button>
      {user?.mustChangePassword ? (
        <Button type="button" variant="ghost" onClick={() => void signOut()}>
          Sign out
        </Button>
      ) : (
        <Link href="/" className="text-center text-sm text-muted-foreground hover:text-foreground">
          Cancel
        </Link>
      )}
    </form>
  );
}
