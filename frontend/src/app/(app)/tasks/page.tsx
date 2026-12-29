import {redirect} from "next/navigation";

// Keep old bookmarks out of the dynamic conversation route.
export default function LegacyTasksPage() {
  redirect("/schedules");
}
