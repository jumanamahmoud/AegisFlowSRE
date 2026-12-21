"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";

import { ServicePanel } from "@/components/service-panel";

export default function ServicePage() {
  const params = useParams<{ id: string }>();
  // Next.js leaves dynamic route values percent-encoded on the client.
  const id = decodeURIComponent(params.id);

  return (
    <div className="max-w-3xl space-y-5">
      <Link href="/services" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" aria-hidden />
        All services
      </Link>
      <ServicePanel serviceId={id} standalone />
    </div>
  );
}
