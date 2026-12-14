import { redirect } from "next/navigation";

// Tickets now share the Alerts & tickets page; this opens its Tickets tab.
export default function OldTicketsPage() {
  redirect("/alerts?type=ticket");
}
