import { requireUser } from "@/lib/guards";
import { signOut } from "@/auth";
import { sectionsFor } from "@/lib/nav";
import { TopNav } from "@/components/top-nav";
import { OnlineOrdersWatch } from "@/components/online-orders-watch";
import { can } from "@/lib/permissions";
import { countNotEntered, ordersVersion } from "@/lib/website/orders";
import { getConnection } from "@/lib/website/sync";

export default async function AppLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const user = await requireUser(); // redirects to /login if not signed in

  // Website orders with no bill yet, beside the menu item. A fault here must not
  // take the rest of the software down with it.
  const online = can(user.access, "onlineOrders")
    ? await Promise.all([countNotEntered(), getConnection(), ordersVersion()]).catch((e) => {
        console.error("[website] menu count failed", e);
        return null;
      })
    : null;

  async function signOutAction() {
    "use server";
    await signOut({ redirectTo: "/login" });
  }

  return (
    <div className="flex min-h-screen flex-col bg-canvas">
      <TopNav
        groups={sectionsFor(user.access)}
        user={{ name: user.name, role: user.role }}
        signOutAction={signOutAction}
        counts={online ? { "/online-orders": online[0] } : {}}
      />
      {online?.[1]?.enabled && <OnlineOrdersWatch notEntered={online[0]} version={online[2]} />}
      <main className="mx-auto w-full max-w-[1520px] flex-1 px-4 py-6 md:px-8 md:py-8">
        {children}
      </main>
    </div>
  );
}
