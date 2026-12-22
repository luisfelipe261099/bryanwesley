import Link from "next/link";
import {
  CalendarPlus,
  Crown,
  Scissors,
  Clock,
  ArrowRight,
  Check,
  CalendarDays,
  History,
  Gift,
  Gem,
  type LucideIcon,
} from "lucide-react";
import { Background } from "@/components/Background";
import { AppHeader } from "@/components/AppHeader";
import { BottomNav } from "@/components/BottomNav";
import { Reveal } from "@/components/Reveal";
import { requireRole } from "@/lib/auth";
import { tutorialPendente } from "@/lib/tutorial";
import { TutorialPrimeiroAcesso } from "@/components/TutorialPrimeiroAcesso";
import { db } from "@/db/client";
import { recurringSlots, planServices, subscriptions, plans, payments } from "@/db/schema";
import { and, desc, eq } from "drizzle-orm";
import { getSettings, gradeDeHorarios } from "@/lib/schedule";
import { listTeam, listServices } from "@/lib/queries";
import { HorarioFixo } from "./HorarioFixo";
import {
  activeSubscription,
  memberStats,
  upcomingForUser,
  historyForUser,
  countForUser,
} from "@/lib/queries";
import { formatBRL, formatDuration } from "@/lib/money";
import { formatShopTime, utcToShopParts, labelFullDate, shopToday } from "@/lib/time";
import { atendimentosDoPlanoNoMes, cicloDoPlano, saldoDeExtras } from "@/lib/appointments";
import { CancelButton, EmptyState, ChangePassword } from "./MeusHorarios";
import { Remarcar } from "./Remarcar";
import { PagarPlano, CancelarPlano, ManterPlano } from "./MinhaAssinatura";
import { isCobrancaOnline } from "@/lib/payments";
import { listOpenDays } from "@/lib/schedule";
import { KeyRound } from "lucide-react";
import { AvisosPush } from "@/components/AvisosPush";
import { chavePublicaPush } from "@/lib/push";

export const dynamic = "force-dynamic";

/** "Hoje, às 17:30" ou "sexta-feira, 18 de setembro às 17:30". */
function whenLabel(date: Date) {
  const parts = utcToShopParts(date);
  const hora = formatShopTime(date);
  if (parts.dateKey === shopToday()) return `Hoje, às ${hora}`;
  return `${labelFullDate(parts.dateKey)} às ${hora}`;
}

function countdown(date: Date) {
  const diff = date.getTime() - Date.now();
  if (diff <= 0) return "Agora";
  const h = Math.floor(diff / 3600_000);
  const m = Math.floor((diff % 3600_000) / 60_000);
  if (h >= 24) return `Em ${Math.floor(h / 24)} dia(s)`;
  return h > 0 ? `Em ${h}h ${m}min` : `Em ${m}min`;
}

/** "05/11" no fuso da loja. */
function dataCurta(d: Date) {
  const p = utcToShopParts(d);
  return `${String(p.day).padStart(2, "0")}/${String(p.month).padStart(2, "0")}`;
}

export default async function ClienteDashboard({
  searchParams,
}: {
  searchParams: { assinatura?: string; pagamento?: string; tutorial?: string; senha?: string };
}) {
  const session = await requireRole(["CLIENT", "ADMIN"]);

  const [subscription, vencida, stats, upcoming, history, totalVisits, fixo, team, services, settings, chavePush, tutorial] =
    await Promise.all([
      activeSubscription(session.id),
      // Vencida também aparece: sem isso o membro inadimplente via a tela
      // de quem nunca assinou, sem entender por que perdeu os benefícios.
      db
        .select({ sub: subscriptions, plan: plans })
        .from(subscriptions)
        .innerJoin(plans, eq(plans.id, subscriptions.planId))
        .where(
          and(
            eq(subscriptions.userId, session.id),
            eq(subscriptions.status, "INADIMPLENTE")
          )
        )
        .orderBy(desc(subscriptions.startedAt))
        .limit(1),
      memberStats(session.id),
      // Todas as semanas do fixo mais os extras: com o teto de 10, as
      // últimas sumiam da lista e não dava para remarcá-las daqui.
      upcomingForUser(session.id, 40),
      historyForUser(session.id),
      countForUser(session.id),
      db.query.recurringSlots.findFirst({
        where: and(
          eq(recurringSlots.userId, session.id),
          eq(recurringSlots.active, true)
        ),
      }),
      listTeam(),
      listServices(),
      getSettings(),
      chavePublicaPush(),
      // O admin também abre esta tela; o tutorial dele é o do painel.
      session.role === "CLIENT" ? tutorialPendente(session.id, "cliente") : Promise.resolve(false),
    ]);
  const days = listOpenDays(settings, settings.maxAdvanceDays);
  const teamChips = team.map((b) => ({ id: b.id, shortName: b.shortName }));

  const proximo = upcoming[0];
  const plan = subscription?.plan;

  // Serviços que o plano cobre — o horário fixo só pode usar esses.
  const covered = plan
    ? (
        await db.query.planServices.findMany({
          where: eq(planServices.planId, plan.id),
        })
      ).map((ps) => ps.serviceId)
    : [];

  // Ciclo de cobrança: quanto já passou desde a última renovação.
  let cicloPct = 0;
  let diasParaRenovar = 0;
  if (subscription) {
    // Começo do ciclo atual, contado do vencimento: o startedAt é o da
    // primeira assinatura e nunca anda, então quem renovou via a barra
    // pela metade logo depois de pagar.
    const inicioCiclo = new Date(subscription.renewsAt);
    inicioCiclo.setMonth(inicioCiclo.getMonth() - (subscription.cycle === "ANUAL" ? 12 : 1));
    const total = Math.max(1, subscription.renewsAt.getTime() - inicioCiclo.getTime());
    const feito = Date.now() - inicioCiclo.getTime();
    cicloPct = Math.max(0, Math.min(100, Math.round((feito / total) * 100)));
    diasParaRenovar = Math.max(
      0,
      Math.ceil((subscription.renewsAt.getTime() - Date.now()) / 86400_000)
    );
  }


  // Contas feitas no banco (lib/queries: memberStats). Feitas aqui sobre o
  // histórico, elas olhavam só os últimos 12 atendimentos — e a "economia"
  // dava sempre R$ 0,00, porque o item coberto pelo plano é gravado com
  // preço zero.
  const { atendimentosNoMes, economiaCents } = stats;
  // Mensalidade gerada (automática ou pelo admin) e ainda não paga.
  const mensalidadeAberta = subscription
    ? await db.query.payments.findFirst({
        where: and(
          eq(payments.subscriptionId, subscription.id),
          eq(payments.kind, "ASSINATURA"),
          eq(payments.status, "PENDENTE")
        ),
        orderBy: (p, { desc }) => [desc(p.id)],
      })
    : null;
  // Limite de atendimentos do plano no mês e os extras liberados.
  const limiteDoPlano = plan?.monthlyLimit ?? null;
  const [usadosDoPlano, extrasDoPlano] = plan
    ? await Promise.all([atendimentosDoPlanoNoMes(session.id, shopToday()), saldoDeExtras(session.id)])
    : [0, 0];
  const planoVencido = !subscription ? vencida[0] : undefined;
  const MESES_RENOVA = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
  // Os atendimentos renovam no dia do pagamento do plano (pago dia 11,
  // renova dia 11), a mesma data do vencimento da mensalidade.
  const fimDoCiclo = plan ? (await cicloDoPlano(session.id, shopToday())).fimKey : shopToday();
  const renovacaoDoMes = `${Number(fimDoCiclo.slice(8, 10))} de ${MESES_RENOVA[Number(fimDoCiclo.slice(5, 7)) - 1]}`;
  const descontoMensalista = plan ? (await getSettings()).memberExtraDiscountPct ?? 0 : 0;

  return (
    <>
      <Background />
      <AppHeader
        badge={plan ? "Membro VIP" : "Cliente"}
        user={{ name: session.name, initial: session.name.charAt(0) }}
      />

      <main className="mx-auto max-w-7xl px-5 pb-28 pt-24 lg:px-8">
        <Reveal>
          <span className="label text-electric">Ateliê Cajuru</span>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <h1 className="font-display text-3xl text-white sm:text-4xl">
              Olá, {session.name.split(" ")[0]}
            </h1>
            {plan && (
              <span className="label inline-flex items-center gap-1.5 rounded-full bg-royal-grad px-3 py-2 text-white shadow-glow-sm">
                <Gem className="h-3 w-3" />
                {plan.name.replace("Plano ", "")}
              </span>
            )}
          </div>
          <p className="mt-2 text-sm text-steel-400">
            {proximo
              ? "Seu próximo horário está confirmado."
              : "Você não tem horário marcado. Bora agendar?"}
          </p>
        </Reveal>

        <AvisosPush
          chavePublica={chavePush}
          usuarioId={session.id}
          papel={session.role === "ADMIN" ? "ADMIN" : "CLIENT"}
          variante="banner"
        />
        <TutorialPrimeiroAcesso
          tour="cliente"
          nome={session.name.split(" ")[0]}
          usuarioId={session.id}
          mostrar={tutorial}
          forcar={searchParams.tutorial === "1"}
        />

        {searchParams.senha === "nova" && (
          <div className="mt-6 rounded-2xl border border-emerald-400/30 bg-emerald-400/10 px-4 py-4 text-sm text-emerald-100">
            Senha nova salva. Da próxima vez, entre com ela.
          </div>
        )}
        {searchParams.assinatura === "pedida" && (
          <Reveal delay={0.02}>
            <div className="mt-6 flex items-start gap-3 rounded-2xl border border-neon/30 bg-neon/[0.07] px-4 py-4 text-sm text-neon">
              <Gem className="mt-0.5 h-5 w-5 flex-none" />
              <span>
                Pedido de assinatura registrado. A barbearia confirma com você
                pelo WhatsApp e libera os benefícios — enquanto isso, você já
                pode agendar normalmente.
              </span>
            </div>
          </Reveal>
        )}

        {searchParams.pagamento === "ok" && (
          <Reveal delay={0.02}>
            <div className="mt-6 flex items-start gap-3 rounded-2xl border border-neon/30 bg-neon/[0.07] px-4 py-4 text-sm text-neon">
              <Check className="mt-0.5 h-5 w-5 flex-none" strokeWidth={3} />
              <span>
                Pagamento recebido. Assim que a confirmação cair, seu plano fica
                ativo — costuma ser na hora.
              </span>
            </div>
          </Reveal>
        )}

        {/* Próximo horário + check-in */}
        {proximo && (
          <Reveal delay={0.04}>
            <div data-tour="proximo" className="glass mt-6 rounded-2xl border-electric/25 p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="label inline-flex items-center gap-1.5 text-electric">
                  <span className="h-1.5 w-1.5 rounded-full bg-neon" />
                  {whenLabel(proximo.startsAt)}
                </span>
                <span className="text-xs font-medium text-steel-400">
                  {countdown(proximo.startsAt)}
                </span>
              </div>
              <div className="mt-4 flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                  <span className="grid h-11 w-11 flex-none place-items-center rounded-xl bg-royal-grad text-white">
                    <Scissors className="h-5 w-5" strokeWidth={1.75} />
                  </span>
                  <div className="min-w-0">
                    <p className="font-display text-lg text-white">
                      {proximo.items.map((i) => i.name).join(" + ")}
                    </p>
                    <p className="text-sm text-steel-400">
                      {proximo.barber.user.name} ·{" "}
                      {formatDuration(proximo.durationMin)}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                  {proximo.status !== "EM_ANDAMENTO" && (
                    <Remarcar
                      appointmentId={proximo.id}
                      durationMin={proximo.durationMin}
                      barberId={proximo.barberId}
                      days={days}
                      team={teamChips}
                    />
                  )}
                  <CancelButton appointmentId={proximo.id} pago={proximo.pagamentoOnline === "PAGO"} />
                </div>
              </div>
            </div>
          </Reveal>
        )}

        <div className="mt-5 grid gap-5 lg:grid-cols-3">
          {/* Assinatura */}
          <Reveal className="lg:col-span-2">
            <div data-tour="clube" className="glass relative h-full overflow-hidden rounded-3xl p-7">
              <div
                aria-hidden="true"
                className="absolute -right-10 -top-10 h-40 w-40 rounded-full bg-electric/15 blur-3xl"
              />
              {plan && subscription ? (
                <>
                  <div className="relative flex flex-wrap items-start justify-between gap-4">
                    <div>
                      <span className="label text-electric">Sua assinatura</span>
                      <div className="mt-2 flex flex-wrap items-end gap-x-2 gap-y-1">
                        <h2 className="font-display text-3xl text-white">
                          {plan.name}
                        </h2>
                        <span className="mb-1 text-sm text-steel-400">
                          {formatBRL(
                            subscription.cycle === "ANUAL"
                              ? plan.annualPriceCents
                              : plan.priceCents
                          )}
                          /mês
                        </span>
                      </div>
                    </div>
                    <span className="inline-flex items-center gap-1.5 rounded-full bg-neon/10 px-3 py-1.5 text-xs font-semibold text-neon">
                      <span className="h-1.5 w-1.5 rounded-full bg-neon" />
                      Ativa
                    </span>
                  </div>

                  <div className="relative mt-7">
                    <div className="flex items-center justify-between text-sm">
                      <span className="text-steel-300">Renovação</span>
                      <span className="font-medium text-white">
                        em {diasParaRenovar} dias
                      </span>
                    </div>
                    <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/8">
                      <div
                        className="h-full rounded-full bg-royal-grad"
                        style={{ width: `${cicloPct}%` }}
                      />
                    </div>
                  </div>

                  {subscription.asaasSubscriptionId && !mensalidadeAberta && (
                    <p className="relative mt-5 rounded-2xl border border-emerald-400/25 bg-emerald-400/10 px-4 py-3 text-sm text-emerald-100">
                      Pagamento automático no cartão: a mensalidade é cobrada sozinha a cada ciclo.
                    </p>
                  )}
                  {mensalidadeAberta && isCobrancaOnline() && (
                    <div className="relative mt-5 rounded-2xl border border-amber-400/30 bg-amber-400/10 p-4">
                      <p className="text-sm font-semibold text-amber-100">
                        Mensalidade em aberto · {formatBRL(mensalidadeAberta.amountCents)}
                      </p>
                      <p className="mt-1 text-xs text-amber-100/80">
                        Pague com Pix ou cartão à vista. Caiu o pagamento, o plano renova sozinho.
                      </p>
                      <div className="mt-3">
                        <PagarPlano rotulo="Pagar com Pix" />
                      </div>
                    </div>
                  )}

                  {/* Pagar antes de vencer (pedido do Bryan): o mês novo conta a
                      partir do vencimento, ninguém perde dias. */}
                  {!mensalidadeAberta &&
                    !subscription.asaasSubscriptionId &&
                    !subscription.canceledAt &&
                    isCobrancaOnline() &&
                    subscription.renewsAt.getTime() <= Date.now() + 35 * 86400_000 && (
                      <div className="relative mt-5 rounded-2xl border border-electric/30 bg-electric/[0.06] p-4">
                        <p className="text-sm font-semibold text-white">
                          {subscription.cycle === "ANUAL" ? "Renovar o plano anual agora" : "Pagar a mensalidade agora"} ·{" "}
                          {formatBRL(subscription.cycle === "ANUAL" ? plan.annualPriceCents * 12 : plan.priceCents)}
                        </p>
                        <p className="mt-1 text-xs text-steel-300">
                          Vence em {labelFullDate(utcToShopParts(subscription.renewsAt).dateKey)}. Pode pagar antes: o próximo mês
                          começa a contar do vencimento, você não perde nenhum dia.
                        </p>
                        <div className="mt-3">
                          <PagarPlano rotulo="Pagar com Pix" />
                        </div>
                      </div>
                    )}

                  {limiteDoPlano !== null && (
                    <div className="relative mt-5">
                      <div className="flex items-center justify-between text-sm">
                        <span className="text-steel-300">Atendimentos do plano até {renovacaoDoMes}</span>
                        <span className="font-medium text-white">
                          {Math.min(usadosDoPlano, limiteDoPlano)} de {limiteDoPlano}
                        </span>
                      </div>
                      <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-white/8">
                        <div
                          className={`h-full rounded-full ${usadosDoPlano >= limiteDoPlano ? "bg-amber-400" : "bg-royal-grad"}`}
                          style={{ width: `${Math.min(100, Math.round((usadosDoPlano / limiteDoPlano) * 100))}%` }}
                        />
                      </div>
                      {/* Pedido do Bryan: no mês de 5 semanas o cliente via o plano
                          "encerrado" sem o mês acabar. Agora o app diz quando
                          os atendimentos voltam e o desconto de mensalista. */}
                      {usadosDoPlano >= limiteDoPlano && extrasDoPlano <= 0 && (
                        <p className="mt-2.5 rounded-xl border border-amber-400/30 bg-amber-400/10 px-3 py-2.5 text-xs leading-relaxed text-amber-100">
                          Você já usou os {limiteDoPlano} atendimentos do plano deste mês.{" "}
                          <b>Eles renovam em {renovacaoDoMes}.</b>{" "}
                          {descontoMensalista > 0
                            ? `Até lá, se quiser cortar, sai como avulso com ${descontoMensalista}% de desconto de mensalista.`
                            : "Até lá, se quiser cortar, sai como avulso."}
                        </p>
                      )}
                      {extrasDoPlano > 0 && (
                        <p className="mt-2 text-xs text-emerald-200">
                          + {extrasDoPlano} atendimento{extrasDoPlano > 1 ? "s" : ""} extra{extrasDoPlano > 1 ? "s" : ""} liberado{extrasDoPlano > 1 ? "s" : ""} para você.
                        </p>
                      )}
                    </div>
                  )}

                  <div className="relative mt-7 grid grid-cols-3 gap-4 border-t border-white/8 pt-6">
                    <MiniStat
                      icon={Scissors}
                      value={String(atendimentosNoMes)}
                      label="Atendimentos no mês"
                    />
                    <MiniStat
                      icon={Gift}
                      value={formatBRL(economiaCents)}
                      label="Economia acumulada"
                      accent
                    />
                    <MiniStat
                      icon={Crown}
                      value={String(totalVisits)}
                      label="Visitas no total"
                    />
                  </div>

                  <div className="relative mt-6 flex flex-wrap gap-3">
                    {subscription.canceledAt ? (
                      <>
                        <p className="w-full text-sm text-amber-200">
                          Cancelamento agendado: você continua membro até{" "}
                          {dataCurta(subscription.renewsAt)}.
                        </p>
                        <ManterPlano />
                      </>
                    ) : (
                      <CancelarPlano />
                    )}
                  </div>
                </>
              ) : planoVencido ? (
                <div className="relative">
                  <span className="label text-amber-300">Assinatura vencida</span>
                  <h2 className="mt-2 font-display text-2xl text-white">
                    {planoVencido.plan.name}
                  </h2>
                  <p className="mt-2 max-w-md text-sm leading-relaxed text-steel-400">
                    O ciclo venceu e os benefícios estão pausados. Acerte o
                    pagamento para voltar a ter o plano valendo — ou encerre,
                    se preferir.
                  </p>
                  <div className="mt-6 grid grid-cols-3 gap-4 border-t border-white/8 pt-6">
                    <MiniStat
                      icon={Scissors}
                      value={String(atendimentosNoMes)}
                      label="Atendimentos no mês"
                    />
                    <MiniStat
                      icon={Gift}
                      value={formatBRL(economiaCents)}
                      label="Economia acumulada"
                    />
                    <MiniStat
                      icon={History}
                      value={String(totalVisits)}
                      label="Visitas no total"
                    />
                  </div>
                  <div className="mt-6 flex flex-wrap gap-3">
                    {/* Sem cobrança online ligada, o botão só devolvia erro
                        depois do clique: o caminho é acertar na barbearia. */}
                    {isCobrancaOnline() ? (
                      <PagarPlano rotulo="Regularizar agora" />
                    ) : (
                      <p className="w-full text-sm text-amber-200">
                        Para regularizar, acerte o pagamento na barbearia — no
                        balcão ou pelo WhatsApp.
                      </p>
                    )}
                    <CancelarPlano vencido />
                  </div>
                </div>
              ) : (
                <div className="relative">
                  <span className="label text-electric">Clube VIP</span>
                  <h2 className="mt-2 font-display text-2xl text-white">
                    Você ainda não é membro
                  </h2>
                  <p className="mt-2 max-w-md text-sm leading-relaxed text-steel-400">
                    Assine um plano e tenha cortes inclusos, prioridade na
                    agenda e benefícios exclusivos todo mês.
                  </p>
                  <div className="mt-6 grid grid-cols-3 gap-4 border-t border-white/8 pt-6">
                    <MiniStat
                      icon={Scissors}
                      value={String(atendimentosNoMes)}
                      label="Atendimentos no mês"
                    />
                    <MiniStat
                      icon={History}
                      value={String(totalVisits)}
                      label="Visitas no total"
                    />
                    <MiniStat
                      icon={Gem}
                      value="—"
                      label="Plano ativo"
                    />
                  </div>
                  <Link
                    href="/planos"
                    className="btn-royal label mt-6 inline-flex items-center gap-2 rounded-full px-6 py-3.5 text-white"
                  >
                    Conhecer os planos
                    <ArrowRight className="h-4 w-4" />
                  </Link>
                </div>
              )}
            </div>
          </Reveal>

          {/* Próximos horários */}
          <Reveal delay={0.08}>
            <div data-tour="horarios" className="glass flex h-full flex-col rounded-3xl p-7">
              <span className="label flex items-center gap-2 text-electric">
                Próximos horários
                {upcoming.length > 0 && (
                  <span className="text-steel-400">{upcoming.length}</span>
                )}
              </span>
              {upcoming.length === 0 ? (
                <div className="mt-5 flex-1">
                  <EmptyState>Nenhum horário marcado ainda.</EmptyState>
                </div>
              ) : (
                <ul className="mt-5 flex-1 space-y-3">
                  {/* Todos, não os três primeiros: quem tem horário fixo
                      tem cinco semanas reservadas e não conseguia ver (nem
                      desmarcar) da quarta em diante. */}
                  {upcoming.map((a) => (
                    <li
                      key={a.id}
                      className="rounded-2xl border border-white/6 bg-white/[0.02] p-3.5"
                    >
                      <p className="truncate text-sm font-semibold text-white">
                        {a.items.map((i) => i.name).join(" + ")}
                      </p>
                      <p className="mt-1 flex flex-wrap items-center gap-3 text-xs text-steel-400">
                        <span className="inline-flex items-center gap-1">
                          <CalendarDays className="h-3 w-3 text-electric" />
                          {whenLabel(a.startsAt)}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3 text-electric" />
                          {formatDuration(a.durationMin)}
                        </span>
                      </p>
                      <div className="mt-1 flex items-center justify-between gap-2">
                        <p className="text-xs text-steel-400">
                          {a.barber.user.name}
                        </p>
                        {a.id !== proximo?.id && a.status !== "EM_ANDAMENTO" && (
                          <span className="flex items-center gap-2">
                            <Remarcar
                              appointmentId={a.id}
                              durationMin={a.durationMin}
                              barberId={a.barberId}
                              days={days}
                              team={teamChips}
                            />
                            <CancelButton appointmentId={a.id} pago={a.pagamentoOnline === "PAGO"} />
                          </span>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <Link
                href="/agendar"
                data-tour="agendar"
                className="btn-royal label mt-5 inline-flex items-center justify-center gap-2 rounded-xl py-4 text-white"
              >
                <CalendarPlus className="h-4 w-4" />
                Agendar horário
              </Link>
            </div>
          </Reveal>
        </div>

        {/* Horário fixo — benefício de assinante */}
        {plan && (
          <Reveal delay={0.12}>
            <div className="mt-5">
              <HorarioFixo
                team={team.map((b) => ({ id: b.id, name: b.user.name, lunchStart: b.lunchStart, lunchEnd: b.lunchEnd }))}
                services={services
                  .filter((s) => covered.includes(s.id))
                  .map((s) => ({ id: s.id, name: s.name, durationMin: s.durationMin }))}
                existing={
                  fixo
                    ? {
                        frequency: fixo.frequency,
                        weekday: fixo.weekday,
                        dayOfMonth: fixo.dayOfMonth,
                        minutesOfDay: fixo.minutesOfDay,
                        barberId: fixo.barberId,
                        serviceIds: fixo.serviceIds ?? [],
                      }
                    : null
                }
                closedWeekdays={settings.closedWeekdays}
                horarios={gradeDeHorarios(settings).filter((h) => settings.memberNightFrom == null || Number(h.slice(0, 2)) * 60 + Number(h.slice(3, 5)) < settings.memberNightFrom)}
              />
            </div>
          </Reveal>
        )}

        <div className="mt-5 grid gap-5 lg:grid-cols-2">
          {/* Benefícios */}
          {plan && (
            <Reveal>
              <div className="glass h-full rounded-3xl p-7">
                <div className="flex items-center gap-2">
                  <Gift className="h-5 w-5 text-electric" />
                  <h3 className="font-display text-lg text-white">
                    Benefícios do seu plano
                  </h3>
                </div>
                <ul className="mt-5 grid gap-3">
                  {plan.features.map((f) => (
                    <li key={f} className="flex items-start gap-2.5 text-sm">
                      <span className="mt-0.5 grid h-5 w-5 flex-none place-items-center rounded-full bg-electric/15">
                        <Check
                          className="h-3 w-3 text-electric"
                          strokeWidth={3}
                        />
                      </span>
                      <span className="text-steel-300">{f}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </Reveal>
          )}

          {/* Histórico */}
          <Reveal delay={0.08} className={plan ? "" : "lg:col-span-2"}>
            <div className="glass h-full rounded-3xl p-7">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-lg text-white">
                  Seus atendimentos
                </h3>
                <span className="text-sm text-steel-400">
                  {totalVisits} concluídos
                  {totalVisits > history.length && (
                    <span className="ml-1 text-steel-400/70">
                      (últimos {history.length} aqui)
                    </span>
                  )}
                </span>
              </div>
              {history.length === 0 ? (
                <div className="mt-5">
                  <EmptyState>
                    Seu histórico aparece aqui depois do primeiro corte.
                  </EmptyState>
                </div>
              ) : (
                <ul className="mt-5 space-y-1">
                  {history.map((h) => (
                    <li
                      key={h.id}
                      className="flex items-center gap-3 rounded-xl px-2 py-2.5 transition-colors hover:bg-white/[0.03]"
                    >
                      <span className="grid h-9 w-9 flex-none place-items-center rounded-lg bg-white/5 text-steel-300">
                        <Scissors className="h-4 w-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-sm font-medium text-white">
                          {h.items.map((i) => i.name).join(" + ")}
                        </span>
                        <span className="text-xs text-steel-400">
                          {whenLabel(h.startsAt)} · {h.barber.user.name}
                        </span>
                      </span>
                      <span
                        className={`label flex-none rounded-full px-2.5 py-1.5 ${
                          h.status === "CANCELADO"
                            ? "bg-white/5 text-steel-400"
                            : h.kind === "ASSINANTE"
                              ? "bg-electric/10 text-electric"
                              : "bg-neon/10 text-neon"
                        }`}
                      >
                        {h.status === "CANCELADO"
                          ? "Cancelado"
                          : h.kind === "ASSINANTE"
                            ? "Incluso"
                            : formatBRL(h.totalCents)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Reveal>
        </div>

        <Reveal delay={0.16}>
          <div className="glass mt-5 rounded-3xl p-7">
            <div className="flex items-center gap-2">
              <KeyRound className="h-5 w-5 text-electric" />
              <h3 className="font-display text-lg text-white">Minha conta</h3>
            </div>
            <p className="mt-1.5 text-sm text-steel-400">
              Login pelo WhatsApp cadastrado. Aqui você troca a senha.
            </p>
            <div className="mt-5 max-w-sm">
              <ChangePassword />
            </div>
          </div>
        </Reveal>
      </main>

      <BottomNav active="cliente" role={session.role} />
    </>
  );
}

function MiniStat({
  icon: Icon,
  value,
  label,
  accent,
}: {
  icon: LucideIcon;
  value: string;
  label: string;
  accent?: boolean;
}) {
  return (
    <div>
      <Icon className={`h-5 w-5 ${accent ? "text-neon" : "text-electric"}`} />
      <div
        className={`mt-2 font-display text-xl ${
          accent ? "text-neon" : "text-white"
        }`}
      >
        {value}
      </div>
      <div className="mt-1 text-xs leading-snug text-steel-400">{label}</div>
    </div>
  );
}
