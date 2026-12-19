import type { Metadata } from "next";
import { AuthCard } from "@/components/auth/auth-card";
import { ChangePasswordForm } from "@/components/auth/change-password-form";
import { pageTitle } from "@/lib/site";

export const metadata: Metadata = { title: pageTitle("Change password") };

export default function ChangePasswordPage() {
  return (
    <AuthCard title="Change password" description="Choose a password only you know.">
      <ChangePasswordForm />
    </AuthCard>
  );
}
