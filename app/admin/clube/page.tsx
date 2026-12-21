import { isCobrancaOnline } from "@/lib/payments";
import {
  clubOverview,
  listPlans,
  listSubscribers,
  countSubscribers,
  openPlanRequests,
  type SituacaoAssinante,
} from "@/lib/queries";
import { asc } from "drizzle-orm";
import { db } from "@/db/client";
import { services as servicesTable } from "@/db/schema";
import { utcToShopParts, labelDayMonth } from "@/lib/time";
import { ClubeManager } from "./ClubeManager";
import { atendimentosDoPlanoNoMes, saldoDeExtras } from "@/lib/appointments";
import { shopToday } from "@/lib/time";
import { requireRole } from "@/lib/auth";

export const dynamic = "force-dynamic";

const POR_PAGINA = 25;
const SITUACOES: SituacaoAssinante[] = ["ativos", "vencidos", "cancelados", "todos"];

export default async function AdminClube({
  searchParams,
}: {
  searchParams: { situacao?: string; plano?: string; q?: string; pagina?: string };
}) {
  // Confere a sessão aqui também: o Next não roda o layout de novo na
  // navegação pelo app nem na volta de uma Server Action.
  await requireRole(["ADMIN"]);
  const situacao = SITUACOES.includes(searchParams.situacao as SituacaoAssinante)
    ? (searchParams.situacao as SituacaoAssinante)
    : "ativos";
  const planoPedido = Number(searchParams.plano ?? 0);
  const planId = Number.isInteger(planoPedido) && planoPedido > 0 ? planoPedido : null;
  const q = (searchParams.q ?? "").trim();
  const pedida = Number(searchParams.pagina ?? 1);
  const pagina = Number.isFinite(pedida) && pedida > 0 ? Math.floor(pedida) : 1;

  const filtro = { situacao, planId, q };
  const [resumo, planos, servicos, pedidos, total, atrasados] = await Promise.all([
    clubOverview(),
    listPlans({ todos: true }),
    db.select().from(servicesTable).orderBy(asc(servicesTable.sortOrder), asc(servicesTable.id)),
    openPlanRequests(),
    countSubscribers(filtro),
    // Quem está devendo a mensalidade, sempre à mão no topo (pedido do Bryan).
    listSubscribers({ situacao: "vencidos", limit: 60 }),
  ]);

  const ultimaPagina = Math.max(1, Math.ceil(total / POR_PAGINA));
  const atual = Math.min(pagina, ultimaPagina);
  const assinantes = await listSubscribers({
    ...filtro,
    limit: POR_PAGINA,
    offset: (atual - 1) * POR_PAGINA,
  });

  // Uso do plano no mês de cada membro da página e o saldo de extras.
  const hoje = shopToday();
  const uso = await Promise.all(
    assinantes.map(async (a) => ({
      usadosNoMes: await atendimentosDoPlanoNoMes(a.userId, hoje),
      extrasSaldo: await saldoDeExtras(a.userId),
    }))
  );

  return (
    <ClubeManager
      cobrancaOnline={isCobrancaOnline()}
      resumo={resumo}
      pedidos={pedidos}
      planos={planos.map((p) => ({
        id: p.id,
        name: p.name,
        kicker: p.kicker,
        tagline: p.tagline,
        priceCents: p.priceCents,
        annualPriceCents: p.annualPriceCents,
        features: p.features,
        highlight: p.highlight,
        badge: p.badge,
        active: p.active,
        serviceIds: p.covers.map((c) => c.id),
        quotas: Object.fromEntries(p.covers.map((c) => [c.id, c.quota])),
        monthlyLimit: p.monthlyLimit ?? null,
      }))}
      servicos={servicos.map((s) => ({ id: s.id, name: s.name }))}
      assinantes={assinantes.map((a, i) => ({
        ...a,
        ...uso[i],
        startedAt: labelDayMonth(utcToShopParts(a.startedAt).dateKey),
        renewsAt: labelDayMonth(utcToShopParts(a.renewsAt).dateKey),
        vencida: a.status === "ATIVA" && a.renewsAt.getTime() < Date.now(),
        // Pediu para sair pelo app: segue membro até o fim do ciclo pago.
        saindo: a.status === "ATIVA" && Boolean(a.canceledAt),
      }))}
      atrasados={atrasados.map((a) => ({
        userId: a.userId,
        name: a.name,
        phone: a.phone,
        phonePending: a.phonePending,
        planName: a.planName,
        valorCents: a.monthlyCents * (a.cycle === "ANUAL" ? 12 : 1),
        venceu: labelDayMonth(utcToShopParts(a.renewsAt).dateKey),
        dias: Math.max(0, Math.floor((Date.now() - a.renewsAt.getTime()) / 86400_000)),
        cartaoAutomatico: a.cartaoAutomatico,
      }))}
      situacao={situacao}
      planId={planId}
      busca={q}
      pagina={atual}
      porPagina={POR_PAGINA}
      total={total}
    />
  );
}
