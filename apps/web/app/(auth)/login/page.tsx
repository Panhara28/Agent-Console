import type { Metadata } from "next";
import { AuthCard } from "@/components/auth/auth-card";
import { LoginForm } from "@/components/auth/login-form";
import { pageTitle } from "@/lib/site";

export const metadata: Metadata = { title: pageTitle("Sign in") };

export default function LoginPage() {
  return (
    <AuthCard title="Sign in" description="Use the account an admin created for you.">
      <LoginForm />
    </AuthCard>
  );
}
