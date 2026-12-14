import { redirect } from "next/navigation";

// "Report an alert" became "File a ticket" (alerts come from monitoring tools; tickets from people).
export default function OldReportAlertPage() {
  redirect("/tickets/new");
}
