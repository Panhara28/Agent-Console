"use client";

import type { ReactNode } from "react";
import { useUser } from "@/components/auth/auth-gate";
import { Card, CardContent } from "@/components/ui/card";

export function AdminOnly({ children }: Readonly<{ children: ReactNode }>) {
  if (useUser().role === "admin") return children;
  return (
    <Card>
      <CardContent className="py-10 text-center text-sm text-muted-foreground">
        Only admins can open this page.
      </CardContent>
    </Card>
  );
}
