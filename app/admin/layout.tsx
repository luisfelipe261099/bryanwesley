import { Background } from "@/components/Background";
import { AppHeader } from "@/components/AppHeader";
import { BottomNav } from "@/components/BottomNav";
import { Heartbeat } from "@/components/Heartbeat";
import { requireRole } from "@/lib/auth";
import { AdminNav } from "./AdminNav";
import { ProvedorAvisoWhatsapp } from "./AgendaHoje";
import { whatsappEnviando } from "@/lib/whatsapp-status";

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await requireRole(["ADMIN"]);
  const avisa = await whatsappEnviando().catch(() => false);
  return (
    <>
      {/* Na impressão (extrato do barbeiro) sai só o conteúdo da página. */}
      <div className="print:hidden">
        <Background />
        <AppHeader
          badge="Gestão executiva"
          user={{ name: session.name, initial: session.name.charAt(0) }}
        />
      </div>
      <main className="mx-auto max-w-7xl overflow-x-clip px-5 pb-28 pt-24 print:max-w-none print:p-0 lg:px-8">
        <div className="print:hidden">
          <AdminNav />
        </div>
        <ProvedorAvisoWhatsapp ligado={avisa}>{children}</ProvedorAvisoWhatsapp>
      </main>
      <div className="print:hidden">
        <BottomNav active="admin" role={session.role} />
      </div>
      <Heartbeat />
    </>
  );
}
