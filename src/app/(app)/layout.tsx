import { redirect } from "next/navigation";
import { auth } from "@/lib/auth";
import { getCurrentAccess, listMembers } from "@/lib/org";
import { AppSidebar } from "@/components/app-sidebar";
import { ViewAs } from "@/components/view-as";
import { isDbConfigured } from "@/lib/db";

export const dynamic = "force-dynamic";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");

  const access = await getCurrentAccess();
  const members = access?.canViewAs ? await listMembers(access.org.id) : [];

  return (
    <div className="flex h-screen w-full overflow-hidden">
      <AppSidebar
        user={session.user}
        orgName={access?.org.name ?? (isDbConfigured() ? "Set up workspace" : "Demo")}
      />
      <main className="flex flex-1 flex-col overflow-hidden">
        {access?.canViewAs ? <ViewAs members={members} current={access.viewingAs} /> : null}
        <div className="min-h-0 flex-1">{children}</div>
      </main>
    </div>
  );
}
