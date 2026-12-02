"use client";

import { Alert } from "@/components/ui/field";
import { hasRole, useMe } from "@/lib/auth";

/** Shows its children to admins only. (The backend enforces the role on every call.) */
export function AdminOnly({ children }: { children: React.ReactNode }) {
  const me = useMe();
  if (hasRole(me, "admin")) return <>{children}</>;
  return (
    <Alert tone="warning" title="Only administrators can use this page">
      Your role is <strong>{me.role}</strong>. Ask an administrator if you need something changed here.
    </Alert>
  );
}
