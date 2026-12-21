"use client";

import { AdminOnly } from "@/components/admin-only";
import { ChannelsCard } from "@/components/delivery-channels";

export default function ChannelsSettingsPage() {
  return (
    <AdminOnly>
      <div className="space-y-3">
        <div>
          <h2 className="text-lg font-semibold tracking-tight">Delivery channels</h2>
          <p className="text-sm text-muted-foreground">
            How on-call pages reach people. Channels are set up on the server (backend/.env); this shows which ones work.
          </p>
        </div>
        <ChannelsCard admin />
      </div>
    </AdminOnly>
  );
}
