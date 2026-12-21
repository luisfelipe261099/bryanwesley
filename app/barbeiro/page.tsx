import { liberarHorariosSemPagamento } from "@/lib/payments";
import { aReceber, devendo, rotuloPagamento } from "@/lib/rotulo-pagamento";
import Link from "next/link";
import {
  Ban,
  Coffee,
  Star,
  Target,
  PiggyBank,
  Wallet,
  Users,
  CalendarPlus,
  Lock,
  Receipt,
  MessageCircle,
  ChevronLeft,
  ChevronRight,
  UserRound,
  type LucideIcon,
  AlertTriangle,
} from "lucide-react";
import { Background } from "@/components/Background";
import { AppHeader } from "@/components/AppHeader";
import { BottomNav } from "@/components/BottomNav";
import { Heartbeat } from "@/components/Heartbeat";
import { AtualizaSozinho } from "@/components/AtualizaSozinho";
import { resolveBarberPct } from "@/lib/commissions";
import { acertoDoMesDoBarbeiro } from "@/lib/reports";
import { Reveal } from "@/components/Reveal";
import { requireRole } from "@/lib/auth";
import { tutorialPendente } from "@/lib/tutorial";
import { TutorialPrimeiroAcesso } from "@/components/TutorialPrimeiroAcesso";
import {
  appointmentsOfDay,
  bloqueiosDoPeriodo,
  dayBounds,
  barberMonthSummary,
  barberTodaySummary,
  getBarberWithUser,
} from "@/lib/queries";
import { formatBRL, formatDuration } from "@/lib/money";
import { formatShopTime, shopToday, addDays, labelWeekday, labelFullDate, utcToShopParts } from "@/lib/time";
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { appointments } from "@/db/schema";
import { formatPhone } from "@/lib/phone";
import { CobrarAtendimento } from "./CobrarAtendimento";
import { CorrigirAtendimento } from "./CorrigirAtendimento";
import { listServices } from "@/lib/queries";
import { carregarRegras } from "@/lib/precos-server";
import { AppointmentActions } from "./AgendaActions";
import { appointmentStatus as statusStyles } from "@/lib/status";
import { AvisosPush } from "@/components/AvisosPush";
import { chavePublicaPush } from "@/lib/push";

export const dynamic = "force-dynamic";


export default async function BarbeiroPanel({
  searchParams,
}: {
  searchParams: { dia?: string; tutorial?: string };
}) {
  const session = await requireRole(["BARBER", "ADMIN"]);

  // Cada um vê só a própria agenda. Admin sem cartão de barbeiro caía no
  // primeiro da equipe (até num desativado) e lia a agenda de outro como
  // se fosse a dele; agora recebe o recado e o caminho da Agenda geral.
  const barber = session.barberId ? await getBarberWithUser(session.barberId) : null;

  if (!barber) {
    return (
      <>
        <Background />
        <AppHeader badge="Barbeiro" user={{ name: session.name, initial: session.name.charAt(0) }} />
        <main className="mx-auto max-w-3xl px-5 pb-28 pt-28 lg:px-8">
          {session.role === "ADMIN" ? (
            <>
              <p className="glass rounded-2xl p-6 text-sm text-steel-300">
                Sua conta de administrador não tem cartão de barbeiro, então
                não há agenda própria aqui. A agenda de toda a equipe fica em{" "}
                <Link href="/admin/agenda" className="text-electric underline underline-offset-2">
                  Admin → Agenda
                </Link>
                .
              </p>
            </>
          ) : (
            <p className="glass rounded-2xl p-6 text-sm text-steel-300">
              Sua conta ainda não está vinculada a um barbeiro. Peça ao
              administrador para fazer o vínculo em Admin → Equipe.
            </p>
          )}
        </main>
        <BottomNav active="barbeiro" role={session.role} />
      </>
    );
  }

  const today = shopToday();
  const dateKey =
    searchParams.dia && /^\d{4}-\d{2}-\d{2}$/.test(searchParams.dia) && addDays(searchParams.dia, 0) === searchParams.dia
      ? searchParams.dia
      : today;

  await liberarHorariosSemPagamento().catch((e) => console.error("Liberar horários:", e));
  const [agenda, bloqueios, mes, hoje, chavePush, tutorial, pctAtual, acerto] = await Promise.all([
    appointmentsOfDay(dateKey, barber.id),
    // Bloqueios do dia (almoço, folga, manutenção): o barbeiro via o
    // buraco na agenda sem saber que era bloqueio, e ia perguntar no
    // balcão se podia encaixar alguém.
    bloqueiosDoPeriodo(dayBounds(dateKey).start, dayBounds(dateKey).end, barber.id),
    barberMonthSummary(barber.id),
    barberTodaySummary(barber.id),
    chavePublicaPush(),
    tutorialPendente(session.id, "barbeiro"),
    // O percentual que vale agora, com as faixas de meta: o cartão mostrava
    // o percentual base e não batia com a comissão logo abaixo.
    resolveBarberPct(barber.id).then((r) => r.pct).catch(() => barber.commissionPct),
    // Pedido do Bryan: o barbeiro vê o "a receber" do mês, já descontados os
    // vales e pagamentos lançados para este mês. Virou o mês, zera.
    acertoDoMesDoBarbeiro(barber.id),
  ]);

  // Catálogo para "Corrigir → Mudar serviços".
  const [catalogo, regras] = await Promise.all([listServices(), carregarRegras()]);
  const catalogoEdicao = catalogo.map((s) => ({
    id: s.id,
    name: s.name,
    priceCents: s.priceCents,
    durationMin: s.durationMin,
    regras: regras.filter((r) => r.serviceId === s.id),
  }));

  // Meta individual, definida pelo admin em Equipe. Meta zerada é "sem
  // meta" — a conta dividia por zero e mostrava "NaN%".
  const metaCents = barber.monthlyGoalCents;
  // A receber do mês: a comissão deste mês menos o lançado para este mês.
  const aReceberMes = mes.barberCents - acerto.pagoDiretoCents - acerto.guardadoCents;
  const metaPct =
    metaCents > 0 ? Math.min(100, Math.round((mes.barberCents / metaCents) * 100)) : null;

  // A tira de dias acompanha o dia aberto, com setas para a semana
  // anterior e a próxima: antes ela ia só de anteontem a daqui a 3 dias,
  // e o barbeiro não tinha como ver quem vem no sábado que vem.
  const week = Array.from({ length: 7 }, (_, i) => {
    const key = addDays(dateKey, i - 3);
    return { key, weekday: labelWeekday(key), dayNum: key.slice(-2) };
  });

  // "Em atendimento" é agora, não no dia que está aberto na tela. E o
  // atendimento esquecido aberto num dia anterior aparece no topo para ser
  // finalizado — escondido, ele travava o início automático do check-in.
  const abertos = await db
    .select({ id: appointments.id, startsAt: appointments.startsAt, clientName: appointments.clientName })
    .from(appointments)
    .where(and(eq(appointments.barberId, barber.id), eq(appointments.status, "EM_ANDAMENTO")))
    .orderBy(asc(appointments.startsAt));
  const inicioDeHoje = dayBounds(today).start;
  const esquecidos = abertos.filter((a) => a.startsAt < inicioDeHoje);
  const emAndamento = abertos.find((a) => a.startsAt >= inicioDeHoje);
  // Iniciar/finalizar só faz sentido no dia (ou para regularizar o passado).
  const podeAgir = dateKey <= today;

  return (
    <>
      <Background />
      <AppHeader
        badge="Barbeiro"
        user={{ name: barber.shortName, initial: barber.user.name.charAt(0) }}
      />

      <main className="mx-auto max-w-3xl px-5 pb-28 pt-24 lg:px-8">
        <AvisosPush chavePublica={chavePush} usuarioId={session.id} papel={session.role === "ADMIN" ? "ADMIN" : "BARBER"} variante="banner" />
        <TutorialPrimeiroAcesso
          tour="barbeiro"
          nome={barber.shortName}
          usuarioId={session.id}
          mostrar={tutorial}
          forcar={searchParams.tutorial === "1"}
        />
        {/* Identidade */}
        <Reveal>
          <div className="glass flex flex-wrap items-center justify-between gap-4 rounded-2xl p-5">
            <div className="flex items-center gap-4">
              <span className="grid h-14 w-14 flex-none place-items-center rounded-2xl bg-royal-grad font-display text-xl text-white ring-2 ring-electric/30">
                {barber.user.name.charAt(0)}
              </span>
              <div className="min-w-0">
                <p className="font-display text-xl text-white">
                  {barber.user.name}
                </p>
                <p className="label mt-1.5 text-steel-400">{barber.title}</p>
                <p className="mt-1.5 inline-flex items-center gap-1 text-xs font-semibold text-gold">
                  <Star className="h-3 w-3 fill-gold" />
                  {(barber.rating / 10).toFixed(1)} · comissão{" "}
                  {pctAtual}%
                </p>
              </div>
            </div>
            <span
              className={`label inline-flex items-center gap-1.5 rounded-full px-3 py-2 ${
                emAndamento
                  ? "bg-neon/10 text-neon"
                  : "border border-white/12 text-steel-400"
              }`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  emAndamento ? "bg-neon" : "bg-steel-400"
                }`}
              />
              {emAndamento ? "Em atendimento" : "Livre"}
            </span>
          </div>
        </Reveal>

        {/* Comissão + atendimentos */}
        <div className="mt-5 grid grid-cols-1 gap-5 sm:grid-cols-2">
          <Reveal delay={0.04}>
            <div data-tour="comissao" className="glass h-full rounded-2xl p-5">
              <div className="label flex items-center gap-2 text-electric">
                <Wallet className="h-3.5 w-3.5" />
                Comissão do mês
              </div>
              <p className="mt-3 font-display text-3xl text-white">
                {formatBRL(mes.barberCents)}
              </p>
              {metaPct !== null ? (
                <>
                  <div className="mt-4 h-2 w-full overflow-hidden rounded-full bg-white/8">
                    <div
                      className="h-full rounded-full bg-royal-grad"
                      style={{ width: `${metaPct}%` }}
                    />
                  </div>
                  <p className="mt-2.5 flex flex-wrap items-center gap-1.5 text-xs text-steel-400">
                    <Target className="h-3.5 w-3.5 text-electric" />
                    Meta {formatBRL(metaCents)} ·{" "}
                    <span className="font-semibold text-electric">{metaPct}%</span>
                  </p>
                </>
              ) : (
                <p className="mt-4 flex items-center gap-1.5 text-xs text-steel-400">
                  <Target className="h-3.5 w-3.5 text-electric" />
                  Sem meta definida para o mês.
                </p>
              )}
              <p className="mt-1.5 text-xs text-steel-400">
                {/* baseCents é o total dos serviços, comissão incluída — não
                    o que fica para a casa. */}
                Gerou {formatBRL(mes.baseCents)} em serviços em{" "}
                {mes.atendimentos} atendimento(s).
              </p>
              <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div className="rounded-xl border border-emerald-400/30 bg-emerald-400/[0.07] p-3.5">
                  <span className="label flex items-center gap-1.5 text-emerald-200">
                    <Wallet className="h-3.5 w-3.5" />
                    {aReceberMes >= 0 ? "A receber no mês" : "Recebido adiantado"}
                  </span>
                  <p className="mt-1.5 font-display text-2xl text-white">{formatBRL(Math.abs(aReceberMes))}</p>
                  {(acerto.pagoDiretoCents > 0 || acerto.guardadoCents > 0) && (
                    <p className="mt-1 text-[11px] leading-snug text-steel-300">
                      Comissão {formatBRL(mes.barberCents)}
                      {acerto.pagoDiretoCents > 0 && <> − recebido {formatBRL(acerto.pagoDiretoCents)}</>}
                      {acerto.guardadoCents > 0 && <> − guardado {formatBRL(acerto.guardadoCents)}</>}
                    </p>
                  )}
                </div>
                {/* Pedido do Bryan: o cofrinho. Parte do acerto fica guardada
                    na barbearia e o barbeiro vê quanto tem lá. */}
                <div className="rounded-xl border border-pink-300/30 bg-pink-300/[0.07] p-3.5">
                  <span className="label flex items-center gap-1.5 text-pink-200">
                    <PiggyBank className="h-3.5 w-3.5" />
                    Cofrinho
                  </span>
                  <p className="mt-1.5 font-display text-2xl text-white">{formatBRL(acerto.cofrinhoCents)}</p>
                  <p className="mt-1 text-[11px] leading-snug text-steel-300">
                    {acerto.cofrinhoCents > 0 ? "Guardado na barbearia. Peça quando quiser." : "Nada guardado ainda."}
                  </p>
                </div>
              </div>
              {acerto.lancamentos.length > 0 && (
                <ul className="mt-2.5 space-y-1 rounded-xl border border-white/8 px-3.5 py-2.5">
                  {acerto.lancamentos.map((v) => {
                    const p = utcToShopParts(v.paidAt);
                    const dia = `${String(p.day).padStart(2, "0")}/${String(p.month).padStart(2, "0")}`;
                    const oque = v.tipo === "GUARDAR" ? "guardado no cofrinho" : v.tipo === "RETIRAR" ? "pago do cofrinho" : "pago";
                    return (
                      <li key={v.id} className="flex justify-between gap-3 text-xs text-steel-300">
                        <span className="min-w-0 truncate">
                          {dia} · {oque}
                          {v.note ? ` · ${v.note}` : ""}
                        </span>
                        <span className={`flex-none tabular-nums ${v.tipo === "PAGAMENTO" ? "text-white" : "text-pink-100"}`}>
                          {v.tipo === "GUARDAR" ? "+" : "−"} {formatBRL(v.amountCents)}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </Reveal>

          <Reveal delay={0.08}>
            <div className="glass h-full rounded-2xl p-5">
              <div className="label flex items-center gap-2 text-electric">
                <Users className="h-3.5 w-3.5" />
                Atendimentos
              </div>
              <p className="mt-3 font-display text-3xl text-white">
                {hoje.total}
                <span className="ml-2 text-base font-normal text-steel-400">
                  hoje
                </span>
              </p>
              <p className="mt-4 text-sm text-steel-300">
                <span className="font-semibold text-neon">
                  {formatBRL(hoje.faturamentoCents)}
                </span>{" "}
                faturados hoje
              </p>
              <p className="mt-1.5 text-xs text-steel-400">
                {hoje.concluidos} concluídos ·{" "}
                {Math.max(0, hoje.total - hoje.concluidos)} na fila
              </p>
            </div>
          </Reveal>
        </div>

        {esquecidos.length > 0 && (
          <div className="mt-5 rounded-2xl border border-amber-400/30 bg-amber-400/10 p-4 text-sm text-amber-100">
            <p className="font-semibold">Atendimento de outro dia ainda em andamento</p>
            <p className="mt-1 text-xs text-amber-100/80">
              Finalize para lançar a comissão no dia certo e fechar o atendimento.
            </p>
            <ul className="mt-3 space-y-2">
              {esquecidos.map((a) => (
                <li key={a.id} className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {a.clientName} · {labelFullDate(utcToShopParts(a.startsAt).dateKey)} às{" "}
                    {formatShopTime(a.startsAt)}
                  </span>
                  <AppointmentActions id={a.id} status="EM_ANDAMENTO" />
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Check-in por QR saiu (pedido do Bryan): o barbeiro inicia o
            atendimento pela própria agenda. */}

        {/* Agenda */}
        <Reveal delay={0.12}>
          <div data-tour="agenda" className="glass mt-5 rounded-2xl p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-display text-lg text-white">Agenda diária</h2>
              <span className="label capitalize text-steel-400">
                {labelFullDate(dateKey)}
              </span>
            </div>

            <div className="mt-4 flex items-center gap-2">
              <Link
                href={`/barbeiro?dia=${addDays(dateKey, -7)}`}
                scroll={false}
                aria-label="Semana anterior"
                className="grid h-9 w-9 flex-none place-items-center rounded-full border border-white/10 text-steel-300 hover:border-electric/40 hover:text-white"
              >
                <ChevronLeft className="h-4 w-4" />
              </Link>
              {dateKey !== today && (
                <Link
                  href="/barbeiro"
                  scroll={false}
                  className="label rounded-full border border-electric/40 px-3 py-2 text-electric"
                >
                  Hoje
                </Link>
              )}
              <Link
                href={`/barbeiro?dia=${addDays(dateKey, 7)}`}
                scroll={false}
                aria-label="Próxima semana"
                className="ml-auto grid h-9 w-9 flex-none place-items-center rounded-full border border-white/10 text-steel-300 hover:border-electric/40 hover:text-white"
              >
                <ChevronRight className="h-4 w-4" />
              </Link>
            </div>
            <div className="mt-3 flex gap-2 overflow-x-auto pb-1">
              {week.map((d) => {
                const on = d.key === dateKey;
                return (
                  <Link
                    key={d.key}
                    href={`/barbeiro?dia=${d.key}`}
                    scroll={false}
                    className={`flex min-w-[54px] flex-none flex-col items-center gap-1 rounded-xl border py-2.5 transition-colors ${
                      on
                        ? "border-electric/60 bg-electric/[0.08]"
                        : "border-white/8 bg-white/[0.02] hover:border-white/20"
                    }`}
                  >
                    <span
                      className={`label capitalize ${
                        on ? "text-electric" : "text-steel-400"
                      }`}
                    >
                      {d.weekday}
                    </span>
                    <span className="font-display text-base text-white">
                      {d.dayNum}
                    </span>
                    <span
                      className={`h-1 w-1 rounded-full ${
                        d.key === today ? "bg-electric" : "bg-transparent"
                      }`}
                    />
                  </Link>
                );
              })}
            </div>

            {bloqueios.length > 0 && (
              <ul className="mt-4 space-y-2">
                {bloqueios.map((b) => (
                  <li
                    key={b.id}
                    className="flex items-center gap-3 rounded-2xl border border-dashed border-amber-400/25 bg-amber-400/[0.04] p-3"
                  >
                    <span className="flex w-14 flex-none flex-col items-center text-amber-200">
                      <span className="font-display text-base leading-none">
                        {formatShopTime(b.startsAt)}
                      </span>
                      <span className="mt-1 text-[10px] opacity-70">
                        até {formatShopTime(b.endsAt)}
                      </span>
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5 text-sm font-semibold text-amber-100">
                        <Ban className="h-3.5 w-3.5 flex-none" />
                        {b.reason?.trim() || "Horário bloqueado"}
                      </span>
                      <span className="text-xs text-amber-200/70">
                        {b.barberName ? "Seu bloqueio" : "Barbearia toda"}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            )}

            {(() => {
              const semPagar = agenda.filter((a) => devendo(a));
              if (!semPagar.length) return null;
              const total = semPagar.reduce((t, a) => t + a.totalCents, 0);
              return (
                <div className="mt-4 rounded-2xl border-2 border-red-500/70 bg-red-500/15 p-3.5">
                  <p className="flex items-center gap-2 font-semibold text-red-100">
                    <AlertTriangle className="h-4 w-4 flex-none text-red-300" />
                    {semPagar.length === 1
                      ? "1 atendimento ainda não foi pago"
                      : `${semPagar.length} atendimentos ainda não foram pagos`}{" "}
                    · {formatBRL(total)}
                  </p>
                  <p className="mt-1 text-xs text-red-100/80">
                    Cobre antes de o cliente sair: toque em <b>Cobrar</b> no horário.
                  </p>
                  <ul className="mt-2 space-y-0.5 text-sm text-red-50">
                    {semPagar.map((a) => (
                      <li key={a.id}>
                        {formatShopTime(a.startsAt)} · {a.clientName} · {formatBRL(a.totalCents)}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })()}

            {agenda.length === 0 ? (
              <p className="mt-5 rounded-2xl border border-dashed border-white/10 px-4 py-8 text-center text-sm text-steel-400">
                {bloqueios.length > 0
                  ? "Nenhum atendimento nesse dia — só o bloqueio acima."
                  : "Nenhum atendimento nesse dia."}
              </p>
            ) : (
              <ul className="mt-5 space-y-2">
                {agenda.map((a) => {
                  const st = statusStyles[a.status];
                  const atual = a.status === "EM_ANDAMENTO";
                  const naoPago = devendo(a);
                  return (
                    <li
                      key={a.id}
                      className={`flex flex-wrap items-center gap-x-3 gap-y-2.5 rounded-2xl border p-3.5 transition-colors ${
                        naoPago
                          ? "border-2 border-red-500/70 bg-red-500/[0.07]"
                          : atual
                          ? "border-electric/50 bg-electric/[0.06]"
                          : "border-white/6 bg-white/[0.02]"
                      }`}
                    >
                      <div className="flex w-14 flex-none flex-col items-center">
                        {atual && (
                          <span className="label mb-1 text-[8px] text-electric">
                            Agora
                          </span>
                        )}
                        <span className="font-display text-base leading-none text-white">
                          {formatShopTime(a.startsAt)}
                        </span>
                        <span className="mt-1 text-[10px] text-steel-400">
                          {formatDuration(a.durationMin)}
                        </span>
                      </div>
                      <div className="hidden h-10 w-px bg-white/8 sm:block" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-semibold text-white">
                          {a.clientName}
                        </p>
                        <p className="truncate text-sm text-steel-400">
                          {a.items.map((i) => i.name).join(" + ")}
                        </p>
                        {a.notes && (
                          <p className="mt-1 rounded-lg border border-electric/20 bg-electric/[0.06] px-2.5 py-1.5 text-xs leading-snug text-electric">
                            {a.notes}
                          </p>
                        )}
                        <p className="mt-1 flex flex-wrap items-center gap-2">
                          <a
                            href={`https://wa.me/55${a.clientPhone}`}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 whitespace-nowrap text-xs text-steel-400 transition-colors hover:text-electric"
                          >
                            <MessageCircle className="h-3 w-3" />
                            {formatPhone(a.clientPhone)}
                          </a>
                          {a.checkedInAt && (
                            <span className="label text-neon">Check-in feito</span>
                          )}
                        </p>
                      </div>
                      {/* No celular, preço, status e ações descem para uma linha
                          própria (alinhada com o nome): na coluna da direita eles
                          espremiam o nome do cliente em "Ricard…". */}
                      <div className="flex w-full flex-wrap items-center gap-2 pl-[4.25rem] sm:w-auto sm:flex-none sm:flex-col sm:items-end sm:gap-1.5 sm:pl-0">
                        <span className="text-sm font-semibold tabular-nums text-white">
                          {a.kind === "ASSINANTE"
                            ? "Plano"
                            : formatBRL(a.totalCents)}
                        </span>
                        {(() => {
                          const pg = rotuloPagamento(a);
                          return pg ? (
                            <span className={`label rounded-full px-2.5 py-1.5 ${pg.cls}`}>{pg.texto}</span>
                          ) : null;
                        })()}
                        <span className={`label rounded-full px-2.5 py-1.5 ${st.cls}`}>
                          {st.label}
                        </span>
                        {podeAgir &&
                          (a.status === "CONFIRMADO" || a.status === "PENDENTE" || a.status === "EM_ANDAMENTO") && (
                          <div className="ml-auto sm:ml-0">
                            <AppointmentActions
                              id={a.id}
                              status={a.status}
                              depoisDoInicio={a.startsAt.getTime() <= Date.now()}
                              naoPagoCents={aReceber(a) ? a.totalCents : 0}
                            />
                          </div>
                        )}
                        {podeAgir && aReceber(a) && (
                          <div className="ml-auto sm:ml-0">
                            <CobrarAtendimento
                              id={a.id}
                              token={a.checkinToken}
                              totalCents={a.totalCents}
                              mensalista={a.mensalista}
                              ajustes={a.items.filter((i) => i.serviceId === null).map((i) => ({ id: i.id, name: i.name, priceCents: i.priceCents }))}
                            />
                          </div>
                        )}
                        {podeAgir && (
                          <div className="ml-auto sm:ml-0">
                            <CorrigirAtendimento
                              id={a.id}
                              status={a.status}
                              pagoNoBalcao={a.pagamentoOnline === "PAGO" && ["DINHEIRO", "PIX_BALCAO", "CARTAO_BALCAO"].includes(a.formaPaga ?? "")}
                              servicos={catalogoEdicao}
                              atuais={a.items.map((i) => i.serviceId).filter((x): x is number => x !== null)}
                              resumo={`${a.clientName.split(" ")[0]} · ${formatShopTime(a.startsAt)}`}
                              dia={dateKey}
                              hora={formatShopTime(a.startsAt)}
                            />
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </Reveal>

        {/* Ações rápidas */}
        <Reveal delay={0.16}>
          <div data-tour="encaixe" className="mt-5">
            <h3 className="label text-steel-400">Ações rápidas</h3>
            {/* Cada papel vê só o que consegue abrir: o barbeiro tocava em
                "Bloquear" e caía na tela de login com "sem permissão". */}
            {session.role === "ADMIN" ? (
              <div className="mt-3 grid grid-cols-3 gap-3">
                <QuickAction icon={CalendarPlus} label="Encaixe" href="/agendar" />
                <QuickAction icon={Lock} label="Bloquear" href="/admin/ajustes#bloqueios" />
                <QuickAction icon={Receipt} label="Relatórios" href="/admin/relatorios" />
              </div>
            ) : (
              <div className="mt-3 grid grid-cols-2 gap-3">
                <QuickAction icon={CalendarPlus} label="Encaixe" href="/agendar" />
                <QuickAction icon={UserRound} label="Minha conta" href="/conta" />
              </div>
            )}
          </div>
        </Reveal>
      </main>

      <BottomNav active="barbeiro" role={session.role} />
      <Heartbeat />
      {/* A tela fica aberta na bancada o dia todo: horário novo, cancelado
          ou remarcado aparece sozinho, e o botão de falta surge na hora. */}
      <AtualizaSozinho />
    </>
  );
}

function QuickAction({
  icon: Icon,
  label,
  href,
}: {
  icon: LucideIcon;
  label: string;
  href: string;
}) {
  return (
    <Link
      href={href}
      className="glass glass-hover flex flex-col items-center gap-2.5 rounded-2xl py-4 text-steel-300 transition-colors hover:text-white"
    >
      <Icon className="h-5 w-5 text-electric" strokeWidth={1.75} />
      <span className="label">{label}</span>
    </Link>
  );
}
