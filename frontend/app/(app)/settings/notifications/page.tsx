"use client";

import { NotificationSettings, StatusEmailSettings } from "@/components/notification-settings";

export default function NotificationsSettingsPage() {
  return (
    <div className="space-y-6">
      <NotificationSettings />
      <StatusEmailSettings />
    </div>
  );
}
