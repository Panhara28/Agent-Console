"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ConnectRepositoryRequestSchema,
  type ConnectRepositoryRequest,
  GitHubAppNotInstalledErrorSchema,
} from "@agent-console/shared";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, ApiError } from "@/lib/api";

function Failure({ error }: Readonly<{ error: unknown }>) {
  const notInstalled =
    error instanceof ApiError ? GitHubAppNotInstalledErrorSchema.safeParse(error.body) : undefined;
  if (notInstalled?.success) {
    return (
      <>
        The GitHub App isn&apos;t installed on that repository, or it doesn&apos;t exist.{" "}
        {/* The schema allows only https://github.com here. */}
        <a
          className="underline"
          href={notInstalled.data.installUrl}
          target="_blank"
          rel="noopener noreferrer"
        >
          Install the App
        </a>
      </>
    );
  }
  if (error instanceof ApiError && error.status === 503) return "The GitHub App isn't available.";
  if (error instanceof ApiError && error.status === 409) return "It changed meanwhile. Try again.";
  return "Couldn't connect the repository.";
}

export function ConnectRepository() {
  const queryClient = useQueryClient();
  const [invalid, setInvalid] = useState(false);
  const connect = useMutation({
    mutationFn: (body: ConnectRepositoryRequest) => api.post("/repositories", body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["repositories"] }),
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const request = ConnectRepositoryRequestSchema.safeParse(
      Object.fromEntries(new FormData(form)),
    );
    setInvalid(!request.success);
    if (request.success) connect.mutate(request.data, { onSuccess: () => form.reset() });
  }

  return (
    <Card>
      <CardContent>
        <form method="post" onSubmit={submit} className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-2">
            <Label htmlFor="owner">Owner</Label>
            <Input id="owner" name="owner" autoComplete="off" required />
          </div>
          <div className="flex flex-col gap-2">
            <Label htmlFor="name">Repository</Label>
            <Input id="name" name="name" autoComplete="off" required />
          </div>
          <Button type="submit" disabled={connect.isPending}>
            {connect.isPending ? "Connecting…" : "Connect repository"}
          </Button>
          {(invalid || connect.isError) && (
            <p role="alert" className="w-full text-sm text-destructive">
              {invalid ? (
                "Enter a GitHub owner and repository name."
              ) : (
                <Failure error={connect.error} />
              )}
            </p>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
