import { redirect } from "next/navigation";

// The incident list is now the Alerts & tickets page; each incident keeps its own page at /incidents/<id>.
export default function OldIncidentsPage() {
  redirect("/alerts");
}
