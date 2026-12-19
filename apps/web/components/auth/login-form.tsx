"use client";

import { loadPage } from "@/lib/load-page";
import { LoginRequestSchema, MeResponseSchema } from "@agent-console/shared";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, ApiError } from "@/lib/api";
import { announceSession } from "@/lib/session";
import { useHydrated } from "@/lib/use-hydrated";

function message(error: unknown): string {
  if (error instanceof ApiError && error.status === 401) return "Invalid email or password.";
  if (error instanceof ApiError && error.status === 429) {
    const minutes = Math.ceil((error.retryAfterSeconds ?? 60) / 60);
    return `Too many attempts. Try again in ${minutes} min.`;
  }
  return "Couldn't sign in. Try again.";
}

export function LoginForm() {
  const hydrated = useHydrated();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const request = LoginRequestSchema.safeParse(
      Object.fromEntries(new FormData(event.currentTarget)),
    );
    if (!request.success) {
      setError("Enter your email and password.");
      return;
    }
    setPending(true);
    setError(undefined);
    try {
      const user = MeResponseSchema.parse(
        await (await api.post("/auth/login", request.data)).json(),
      );
      announceSession("signed-in");
      loadPage(user.mustChangePassword ? "/change-password" : "/");
    } catch (failure) {
      setError(message(failure));
      setPending(false);
    }
  }

  return (
    // method="post": a submit before the scripts load must not put the password in the URL.
    <form method="post" noValidate onSubmit={submit} className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <Label htmlFor="email">Email</Label>
        <Input id="email" name="email" type="email" autoComplete="username" required />
      </div>
      <div className="flex flex-col gap-2">
        <Label htmlFor="password">Password</Label>
        <Input
          id="password"
          name="password"
          type="password"
          autoComplete="current-password"
          required
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" disabled={!hydrated || pending}>
        {pending ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}
