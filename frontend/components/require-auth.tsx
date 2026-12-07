"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect } from "react";

import { useAuth } from "@/lib/auth";

/** Shows its children only to signed-in people; everyone else goes to /login. */
export function RequireAuth({ children }: { children: React.ReactNode }) {
  const { state } = useAuth();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (state.status === "signed_out") {
      router.replace(`/login?next=${encodeURIComponent(pathname || "/incidents")}`);
    }
  }, [state.status, router, pathname]);

  if (state.status !== "signed_in") {
    return (
      <div className="flex flex-1 items-center justify-center p-10 text-sm text-muted-foreground" role="status">
        Loading…
      </div>
    );
  }
  return <>{children}</>;
}
