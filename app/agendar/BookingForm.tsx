"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  AlertCircle,
  ArrowRight,
  Check,
  Clock,
  CalendarDays,
  Banknote,
  CreditCard,
  QrCode,
  Sparkles,
  Crown,
  Loader2,
} from "lucide-react";
import { serviceIcons } from "@/components/serviceIcons";
import { formatBRL, formatDuration } from "@/lib/money";
import { precoNoDia, regraDoHorario, rotuloDias, rotuloFaixa, type RegraPreco } from "@/lib/precos";
import { weekdayOf } from "@/lib/time";
import { normalizePhone } from "@/lib/phone";
import { formatarCpf } from "@/lib/cpf";
import type { Service, Plan } from "@/db/schema";
import type { Slot } from "@/lib/schedule";
import type { DayOption } from "@/lib/schedule";
import { fetchAvailability, submitBooking } from "./actions";

type TeamMember = { id: number; shortName: string; name: string };

const periods = [
  { label: "Manhã", test: (t: string) => t < "12:00" },
  { label: "Tarde", test: (t: string) => t >= "12:00" && t < "18:00" },
  { label: "Noite", test: (t: string) => t >= "18:00" },
];

export function BookingForm({
  services,
  team,
  days,
  plan,
  viewer,
  prefill,
  minAdvanceHours,
  avisaPorWhatsapp = false,
  usoPorMes = {},
  atendimentosPorMes = {},
  extrasSaldo = 0,
  barberPadrao = null,
  daCasa = false,
  regras = [],
  cobrancaOnline = false,
  noiteMensalista = null,
  hoje = null,
  descontoMensalista = 0,
  cicloDoDia = {},
  renovaPorCiclo = {},
}: {
  /** Dia da agenda → período do plano (primeiro dia do período). */
  cicloDoDia?: Record<string, string>;
  /** Período → quando os atendimentos renovam ("11 de janeiro"). */
  renovaPorCiclo?: Record<string, string>;
  /** Desconto (%) do mensalista no avulso depois dos atendimentos do mês. */
  descontoMensalista?: number;

  /** Dia de hoje na barbearia: para outro dia, o cliente paga antes. */
  hoje?: string | null;
  /** Minuto do dia a partir do qual o plano não cobre (mensalista à noite). */
  noiteMensalista?: number | null;
  /** Pix e cartão pelo Asaas estão ligados. */
  cobrancaOnline?: boolean;
  services: Service[];
  /** Preço por turno (noite, sábado…): vale o do horário escolhido. */
  regras?: RegraPreco[];
  team: TeamMember[];
  days: DayOption[];
  plan: (Plan & { covers: { id: number; quota: number | null }[] }) | null;
  /** Cota do plano já usada em cada mês ("AAAA-MM" → serviço → vezes). */
  usoPorMes?: Record<string, Record<number, number>>;
  /** Atendimentos do plano já usados em cada mês ("AAAA-MM" → vezes). */
  atendimentosPorMes?: Record<string, number>;
  /** Atendimentos extras liberados pelo admin que ainda sobram. */
  extrasSaldo?: number;
  /** Encaixe do barbeiro: começa com ele mesmo escolhido, não "mais rápido". */
  barberPadrao?: number | null;
  /** Equipe lançando encaixe: a antecedência mínima não vale para ela. */
  daCasa?: boolean;
  viewer: { name: string; phone: string; temCpf?: boolean } | null;
  /** O que veio no link mandado pelo WhatsApp. */
  prefill?: {
    nome: string | null;
    fone: string | null;
    servicoId: number | null;
    dia: string | null;
  };
  minAdvanceHours: number;
  /** O WhatsApp está mandando mensagem? Só então a tela promete isso. */
  avisaPorWhatsapp?: boolean;
}) {
  const isSub = !!plan;

  // Pedido do Bryan: o mensalista já entra com o serviço do plano dele
  // marcado e só escolhe o barbeiro e o horário (escolhendo na lista, ele
  // marcava o serviço errado). A lista fica atrás de "Trocar ou adicionar".
  const doPlano =
    plan && !daCasa ? plan.covers.map((c) => c.id).filter((id) => services.some((s) => s.id === id)) : [];
  const [selected, setSelected] = useState<number[]>(
    prefill?.servicoId ? [prefill.servicoId] : doPlano
  );
  const [listaAberta, setListaAberta] = useState(doPlano.length === 0 || !!prefill?.servicoId);
  // O barbeiro que lança o encaixe começa com ele mesmo escolhido: no
  // "mais rápido" o atendimento ia para a agenda de outro (o primeiro da
  // lista), e o check-in dele recusava "é de outro barbeiro".
  // Pedido do Bryan: sem "mais rápido" — o cliente escolhe o barbeiro.
  // Com um só na equipe, ele já vem escolhido.
  const [barberId, setBarberId] = useState<number | null>(
    barberPadrao && team.some((b) => b.id === barberPadrao)
      ? barberPadrao
      : team.length === 1
        ? team[0].id
        : null
  );
  const [dateKey, setDateKey] = useState<string | null>(
    prefill?.dia ?? days[0]?.dateKey ?? null
  );
  const [time, setTime] = useState<string | null>(null);
  // O cliente logado manda; depois dele, o que veio no link.
  const [name, setName] = useState(viewer?.name ?? prefill?.nome ?? "");
  const [phone, setPhone] = useState(viewer?.phone ?? prefill?.fone ?? "");
  const [notes, setNotes] = useState("");
  const [pagamento, setPagamento] = useState<"PIX" | "CARTAO" | "BALCAO" | null>(null);
  const [cpf, setCpf] = useState("");
  const [precisaCpf, setPrecisaCpf] = useState(false);

  const [slots, setSlots] = useState<Slot[]>([]);
  const [closed, setClosed] = useState(false);
  const [motivo, setMotivo] = useState<string | null>(null);
  const [erroAgenda, setErroAgenda] = useState<string | null>(null);
  /** Muda para forçar uma nova consulta depois de uma falha. */
  const [tentativa, setTentativa] = useState(0);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  const chosen = services.filter((s) => selected.includes(s.id));
  // O plano é de quem o tem: marcando com outro WhatsApp (para o amigo, o
  // filho), o servidor cobra avulso — e a tela dizia "Incluso no plano".
  const outroFone =
    isSub && !!viewer?.phone && normalizePhone(phone).length >= 10 && normalizePhone(phone) !== normalizePhone(viewer.phone);
  // O plano cobre o serviço — e ainda tem cota no mês do dia escolhido?
  // Limite de atendimentos do mês do plano: acabou e sem extras, sai avulso.
  const limite = plan?.monthlyLimit ?? null;
  // Período do plano do dia escolhido (pago dia 11: de 11 a 11).
  const ciclo = (dateKey && cicloDoDia[dateKey]) || (dateKey ?? "").slice(0, 7);
  const renovaEm = renovaPorCiclo[ciclo] ?? null;
  const feitosNoMes = atendimentosPorMes[ciclo] ?? 0;
  const estourouLimite = isSub && !outroFone && limite !== null && feitosNoMes >= limite;
  const semExtras = estourouLimite && extrasSaldo <= 0;
  // À noite o plano não cobre: mensalista corta de noite só avulso.
  const minutoEscolhido = time ? Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5)) : null;
  const deNoite = isSub && noiteMensalista !== null && minutoEscolhido !== null && minutoEscolhido >= noiteMensalista;
  // Mensalista marcando para ele mesmo pelo site: a noite nem aparece.
  const semNoite = isSub && !daCasa && !outroFone && noiteMensalista !== null;
  const cobre = (id: number) => {
    if (outroFone || semExtras || deNoite) return false;
    const c = plan?.covers.find((x) => x.id === id);
    if (!c) return false;
    if (c.quota === null) return true;
    const usados = usoPorMes[ciclo]?.[id] ?? 0;
    return usados < c.quota;
  };
  // Total do que será cobrado: o que o plano cobre não entra. Antes o
  // resumo dizia "Incluso" na linha e somava o preço cheio no total.
  // Preço do turno do horário escolhido; antes de escolher, o normal.
  const precoCheio = (s: Service) => (dateKey && time ? precoNoDia(s, regras, dateKey, time) : s.priceCents);
  // Acabaram os atendimentos do mês (sem extras): o serviço do plano sai
  // avulso com o desconto de mensalista — o mesmo cálculo do servidor.
  // Serviço do plano que o plano não cobre agora (limite do mês ou cota do
  // serviço acabou): o mesmo desconto que o servidor aplica.
  const comDescontoMensalista = (s: Service) =>
    !outroFone && !deNoite && descontoMensalista > 0 && !!plan?.covers.some((c) => c.id === s.id) && !cobre(s.id);
  const precoDe = (s: Service) => {
    const cheio = precoCheio(s);
    return comDescontoMensalista(s) ? Math.round((cheio * (100 - descontoMensalista)) / 100) : cheio;
  };
  const turnoDe = (s: Service) => {
    if (!dateKey || !time) return null;
    const [h, m] = time.split(":").map(Number);
    return regraDoHorario(regras, s.id, weekdayOf(dateKey), h * 60 + m);
  };
  const totalCents = chosen.reduce((acc, s) => acc + (cobre(s.id) ? 0 : precoDe(s)), 0);
  const tudoIncluso = isSub && chosen.length > 0 && chosen.every((s) => cobre(s.id));
  // Serviços do plano cuja cota do mês já acabou: saem cobrados.
  const foraDaCota = outroFone
    ? []
    : chosen.filter((s) => plan?.covers.some((c) => c.id === s.id) && !cobre(s.id));
  const totalMin = chosen.reduce((acc, s) => acc + s.durationMin, 0);
  const selectedDay = days.find((d) => d.dateKey === dateKey);
  const barber = team.find((b) => b.id === barberId);

  // Recarrega a grade sempre que muda o que afeta a disponibilidade.
  useEffect(() => {
    if (!dateKey || totalMin === 0 || barberId === null) {
      setSlots([]);
      return;
    }
    let cancelled = false;
    setLoadingSlots(true);
    setErroAgenda(null);
    fetchAvailability({ dateKey, durationMin: totalMin, barberId })
      .then((res) => {
        if (cancelled) return;
        setSlots(res.slots);
        setClosed(res.closed);
        setMotivo(res.motivo ?? null);
        // Se o horário escolhido deixou de existir, limpa a seleção.
        setTime((current) =>
          current && res.slots.some((s) => s.time === current && s.available)
            ? current
            : null
        );
      })
      .catch(() => {
        // Sem tratamento, a consulta que falha (rede caiu, servidor fora)
        // deixava a lista vazia e a tela dizia "nenhum horário livre" —
        // o cliente desistia achando que o dia estava lotado.
        if (cancelled) return;
        setSlots([]);
        setClosed(false);
        setErroAgenda(
          "Não foi possível carregar os horários. Verifique sua conexão e tente de novo."
        );
      })
      .finally(() => !cancelled && setLoadingSlots(false));
    return () => {
      cancelled = true;
    };
  }, [dateKey, totalMin, barberId, tentativa]);

  // Passo do pagamento: só quando há o que pagar (fora do plano).
  const cobra = chosen.length > 0 && totalCents > 0;
  // Para outro dia, o horário só fica garantido com o pagamento pelo app.
  const pagaAntes = !daCasa && cobrancaOnline && !!dateKey && !!hoje && dateKey > hoje;
  useEffect(() => {
    if (pagaAntes && pagamento === "BALCAO") setPagamento(null);
  }, [pagaAntes, pagamento]);
  const online = pagamento === "PIX" || pagamento === "CARTAO";
  // O CPF salvo vale só para o próprio cliente logado, com o WhatsApp dele.
  const cpfSalvoServe = !daCasa && !!viewer?.temCpf && !outroFoneDoViewer();
  const mostraCpf = online && (precisaCpf || !cpfSalvoServe);
  function outroFoneDoViewer() {
    return !!viewer?.phone && normalizePhone(phone) !== normalizePhone(viewer.phone);
  }
  const cpfOk = !mostraCpf || cpf.replace(/\D/g, "").length === 11 || daCasa;

  const canConfirm =
    (!cobra || !cobrancaOnline || (pagamento !== null && cpfOk)) &&
    selected.length > 0 &&
    barberId !== null &&
    !!dateKey &&
    !!time &&
    name.trim().length > 2 &&
    phone.replace(/\D/g, "").length >= 10 &&
    !pending;

  function toggle(id: number) {
    setSelected((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  }

  function confirm() {
    setError(null);
    startTransition(async () => {
      try {
      const res = await submitBooking({
        serviceIds: selected,
        dateKey: dateKey!,
        time: time!,
        barberId,
        clientName: name,
        clientPhone: phone,
        notes: notes || undefined,
        pagamento: cobra ? (cobrancaOnline ? pagamento ?? "BALCAO" : "BALCAO") : undefined,
        cpf: online && cpf ? cpf : undefined,
      });
      if (res.ok) {
        // Confirmação é uma página de verdade: sobrevive a recarregar,
        // dá para salvar e mandar no WhatsApp.
        router.push(`/agendar/confirmado/${res.token}`);
        return;
      } else {
        setError(res.error);
        if (res.precisaCpf) {
          setPrecisaCpf(true);
          return;
        }
        // O horário pode ter sido tomado — recarrega a grade.
        if (dateKey && totalMin > 0) {
          const fresh = await fetchAvailability({
            dateKey,
            durationMin: totalMin,
            barberId,
          });
          setSlots(fresh.slots);
          setTime(null);
        }
      }
      } catch (e) {
        // Falha inesperada (rede, servidor): o cliente precisa saber.
        console.error(e);
        setError(
          "Não conseguimos falar com o servidor agora. Confira sua conexão e tente de novo."
        );
      }
    });
  }

  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_330px]">
      <div className="min-w-0 space-y-10">
        {/* ── 1. Serviço ── */}
        <section>
          <StepTitle n={1} title={listaAberta ? "Escolha o serviço" : "Seu serviço"} />
          {!listaAberta && (
            <div className="mt-4 rounded-2xl border border-electric/60 bg-electric/[0.07] p-4">
              <p className="label text-electric">Do seu {plan?.name}</p>
              <ul className="mt-2.5 space-y-2">
                {chosen.map((s) => (
                  <li key={s.id} className="flex items-center justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-2.5 font-semibold text-white">
                      <Check className="h-4 w-4 flex-none text-electric" strokeWidth={3} />
                      <span className="truncate">{s.name}</span>
                    </span>
                    <span className="flex-none text-xs text-steel-300">{formatDuration(s.durationMin)}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-sm text-steel-300">
                Já está marcado. Escolha só o barbeiro e o horário.
              </p>
              <button
                type="button"
                onClick={() => setListaAberta(true)}
                className="label mt-3 inline-flex min-h-[44px] items-center text-electric underline underline-offset-4"
              >
                Trocar ou adicionar serviço
              </button>
            </div>
          )}
          <div className={listaAberta ? "mt-4 space-y-2.5" : "hidden"}>
            {services.map((s) => {
              const Icon = serviceIcons[s.slug] ?? serviceIcons.corte;
              const active = selected.includes(s.id);
              const covered = cobre(s.id);
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => toggle(s.id)}
                  aria-pressed={active}
                  className={`flex w-full items-center gap-4 rounded-2xl border p-4 text-left transition-all ${
                    active
                      ? "border-electric/60 bg-electric/[0.07] shadow-glow-sm"
                      : "border-white/8 bg-surface/70 hover:border-white/20"
                  }`}
                >
                  <span
                    className={`grid h-11 w-11 flex-none place-items-center rounded-xl transition-colors ${
                      active
                        ? "bg-royal-grad text-white"
                        : "border border-white/10 bg-white/5 text-steel-300"
                    }`}
                  >
                    <Icon className="h-5 w-5" strokeWidth={1.75} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold leading-snug text-white">
                      {s.name}
                    </span>
                    <span className="mt-0.5 block text-xs text-steel-400">
                      <span className="text-steel-300">
                        {formatDuration(s.durationMin)}
                      </span>
                      <span className="hidden sm:inline"> · {s.description}</span>
                    </span>
                    {!covered &&
                      regras
                        .filter((r) => r.serviceId === s.id)
                        .map((r) => (
                          <span key={r.id} className="mt-0.5 block text-xs text-amber-200/90">
                            {r.label ? `${r.label}: ` : ""}
                            {formatBRL(r.priceCents)} ({rotuloDias(r.weekdays)}, {rotuloFaixa(r)})
                          </span>
                        ))}
                  </span>
                  <span className="flex flex-none items-center gap-3">
                    <span
                      className={`font-display text-base tabular-nums ${
                        covered ? "text-electric" : "text-white"
                      }`}
                    >
                      {covered ? "Incluso" : formatBRL(comDescontoMensalista(s) ? precoDe(s) : s.priceCents)}
                    </span>
                    <span
                      className={`grid h-6 w-6 place-items-center rounded-full border transition-colors ${
                        active
                          ? "border-electric bg-electric text-ink"
                          : "border-white/20"
                      }`}
                    >
                      {active && <Check className="h-3.5 w-3.5" strokeWidth={3} />}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* ── 2. Barbeiro & horário ── */}
        <section>
          <StepTitle n={2} title="Barbeiro & horário" />

          <div className="mt-4 flex flex-wrap gap-2">
            {team.map((b) => (
              <ChipButton
                key={b.id}
                active={barberId === b.id}
                onClick={() => setBarberId(b.id)}
              >
                {b.shortName}
              </ChipButton>
            ))}
          </div>

          <div className="mt-5 flex gap-2.5 overflow-x-auto pb-1">
            {days.map((d) => {
              const active = dateKey === d.dateKey;
              return (
                <button
                  key={d.dateKey}
                  type="button"
                  onClick={() => {
                    setDateKey(d.dateKey);
                    setTime(null);
                  }}
                  className={`flex min-w-[92px] flex-none flex-col items-center gap-1 rounded-2xl border px-4 py-3 transition-all ${
                    active
                      ? "border-electric/60 bg-electric/[0.07] shadow-glow-sm"
                      : "border-white/8 bg-surface/70 hover:border-white/20"
                  }`}
                >
                  <span
                    className={`label capitalize ${
                      active ? "text-electric" : "text-steel-400"
                    }`}
                  >
                    {d.weekday}
                  </span>
                  <span className="font-display text-sm text-white">
                    {d.dayLabel}
                  </span>
                </button>
              );
            })}
          </div>

          {selected.length === 0 ? (
            <p className="mt-5 rounded-2xl border border-dashed border-white/10 px-4 py-6 text-center text-sm text-steel-400">
              Escolha um serviço para ver os horários livres.
            </p>
          ) : barberId === null ? (
            <p className="mt-5 rounded-2xl border border-dashed border-white/10 px-4 py-6 text-center text-sm text-steel-400">
              Escolha o barbeiro para ver os horários livres.
            </p>
          ) : loadingSlots ? (
            <p className="mt-5 flex items-center justify-center gap-2 rounded-2xl border border-dashed border-white/10 px-4 py-6 text-sm text-steel-400">
              <Loader2 className="h-4 w-4 animate-spin" />
              Consultando a agenda…
            </p>
          ) : erroAgenda ? (
            <div className="mt-5 rounded-2xl border border-amber-400/30 bg-amber-400/10 px-4 py-5 text-center text-sm text-amber-200">
              <p>{erroAgenda}</p>
              <button
                type="button"
                onClick={() => setTentativa((n) => n + 1)}
                className="btn-outline label mt-3 inline-flex items-center gap-2 rounded-full px-4 py-2.5 text-electric"
              >
                Tentar de novo
              </button>
            </div>
          ) : closed ? (
            <p className="mt-5 rounded-2xl border border-dashed border-white/10 px-4 py-6 text-center text-sm text-steel-400">
              {motivo === "folga"
                ? "Esse profissional não atende nesse dia. Escolha outro dia ou outro barbeiro."
                : motivo === "sem-equipe"
                  ? "Nenhum profissional disponível nesse dia."
                  : "A barbearia não abre nesse dia."}
            </p>
          ) : (
            <div className="mt-5 space-y-5">
              {periods.map((p) => {
                // Mensalista não vê a noite (pedido do Bryan): nem pagando.
                const list = slots.filter(
                  (s) =>
                    p.test(s.time) &&
                    !(semNoite && Number(s.time.slice(0, 2)) * 60 + Number(s.time.slice(3, 5)) >= noiteMensalista!)
                );
                if (list.length === 0) return null;
                return (
                  <div key={p.label}>
                    <h4 className="label mb-2.5 text-steel-400">{p.label}</h4>
                    <div className="grid grid-cols-4 gap-2.5 sm:grid-cols-6">
                      {list.map((slot) => {
                        const active = time === slot.time;
                        return (
                          <button
                            key={slot.time}
                            type="button"
                            disabled={!slot.available}
                            title={
                              slot.reason === "antecedencia"
                                ? daCasa
                                  ? "Horário já passou"
                                  : `Exige ${minAdvanceHours}h de antecedência`
                                : slot.reason === "ocupado"
                                  ? "Horário ocupado"
                                  : undefined
                            }
                            onClick={() => setTime(slot.time)}
                            className={`rounded-xl border py-3 text-center text-sm font-semibold tabular-nums transition-all ${
                              !slot.available
                                ? "cursor-not-allowed border-white/5 bg-white/[0.01] text-steel-400/40 line-through"
                                : active
                                  ? "btn-royal border-transparent text-white"
                                  : "border-white/8 bg-surface/70 text-white hover:border-electric/45"
                            }`}
                          >
                            {slot.time}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
              {slots.every((s) => !s.available) && (
                <p className="text-sm text-steel-400">
                  Nenhum horário livre nesse dia. Tente outra data ou outro
                  barbeiro.
                </p>
              )}
            </div>
          )}
        </section>

        {/* ── 3. Seus dados (ou os do cliente, quando é a equipe que marca) ── */}
        <section>
          <div className="flex items-center justify-between">
            <StepTitle n={3} title={daCasa ? "Dados do cliente" : "Seus dados"} />
            {!viewer && !daCasa && <span className="label text-steel-400">Sem senha</span>}
          </div>
          <div className="mt-4 space-y-4">
            <Field
              label="Nome completo"
              value={name}
              onChange={setName}
              placeholder="Ex.: Gabriel Silva"
              autoComplete="name"
            />
            <Field
              label="WhatsApp (com DDD)"
              value={phone}
              onChange={setPhone}
              placeholder="(11) 9 0000-0000"
              type="tel"
              autoComplete="tel"
            />
            <label className="block">
              <span className="label mb-2 block text-steel-400">
                Observação (opcional)
              </span>
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={3}
                maxLength={500}
                placeholder="Ex.: máquina 2 nas laterais, barba na navalha…"
                className="w-full resize-none rounded-xl border border-white/10 bg-surface-2 px-4 py-3 text-white outline-none transition-colors placeholder:text-steel-400/60 focus:border-electric/60 focus:ring-2 focus:ring-electric/20"
              />
            </label>
            <p className="text-xs text-steel-400">
              {daCasa
                ? avisaPorWhatsapp
                  ? "O cliente recebe a confirmação no WhatsApp."
                  : "O WhatsApp ainda não está conectado: avise o cliente do horário."
                : avisaPorWhatsapp
                  ? "Você recebe a confirmação e um lembrete no WhatsApp."
                  : "A confirmação aparece na hora, na próxima tela."}
            </p>
          </div>
        </section>

        {/* ── 4. Pagamento (só o que não é do plano) ── */}
        {cobra && (
          <section>
            <StepTitle n={4} title="Pagamento" />
            {cobrancaOnline ? (
              <>
                {pagaAntes && (
                  <p className="mt-3 rounded-xl border border-amber-400/30 bg-amber-400/10 px-3.5 py-2.5 text-sm text-amber-100">
                    Para agendar para outro dia, o pagamento é feito agora, pelo app: o horário só fica marcado
                    quando o pagamento cai (até lá, outra pessoa pode marcar o mesmo horário). Para hoje, dá
                    para pagar na barbearia.
                    <b className="mt-1.5 block">Se você não comparecer, o valor pago não será devolvido.</b>
                  </p>
                )}
                <div className={`mt-4 grid gap-2.5 ${pagaAntes ? "sm:grid-cols-2" : "sm:grid-cols-3"}`}>
                  {(
                    [
                      { v: "PIX", rotulo: "Pix", desc: "Paga agora pelo app", Icon: QrCode },
                      { v: "CARTAO", rotulo: "Cartão", desc: "Crédito à vista, agora pelo app", Icon: CreditCard },
                      {
                        v: "BALCAO",
                        rotulo: "Na barbearia",
                        // Mensalista não paga em dinheiro: no salão é Pix ou cartão à vista.
                        desc: isSub ? "Pix ou cartão à vista, na hora (sem dinheiro)" : "Dinheiro ou maquininha, na hora",
                        Icon: Banknote,
                      },
                    ] as const
                  ).filter(({ v }) => !(pagaAntes && v === "BALCAO")).map(({ v, rotulo, desc, Icon }) => {
                    const on = pagamento === v;
                    return (
                      <button
                        key={v}
                        type="button"
                        aria-pressed={on}
                        onClick={() => setPagamento(v)}
                        className={`flex items-center gap-3 rounded-2xl border p-4 text-left transition-all sm:flex-col sm:items-start ${
                          on
                            ? "border-electric/60 bg-electric/[0.07] shadow-glow-sm"
                            : "border-white/8 bg-surface/70 hover:border-white/20"
                        }`}
                      >
                        <span
                          className={`grid h-10 w-10 flex-none place-items-center rounded-xl ${
                            on ? "bg-royal-grad text-white" : "border border-white/10 bg-white/5 text-steel-300"
                          }`}
                        >
                          <Icon className="h-5 w-5" />
                        </span>
                        <span>
                          <span className="block font-semibold text-white">{rotulo}</span>
                          <span className="block text-xs text-steel-400">{desc}</span>
                        </span>
                      </button>
                    );
                  })}
                </div>
                {mostraCpf && (
                  <div className="mt-4">
                    <Field
                      label={daCasa ? "CPF do cliente" : "Seu CPF"}
                      value={cpf}
                      onChange={(v) => setCpf(formatarCpf(v))}
                      placeholder="000.000.000-00"
                      autoComplete="off"
                    />
                    <p className="mt-1.5 text-xs text-steel-400">
                      {daCasa
                        ? "O Asaas pede o CPF para Pix e cartão. Se o cliente já tem CPF no cadastro, pode deixar em branco."
                        : "O Asaas, que processa o pagamento, pede o CPF para Pix e cartão."}
                    </p>
                  </div>
                )}
                {online && (
                  <p className="mt-3 text-xs text-steel-400">
                    {pagamento === "PIX"
                      ? "Na próxima tela aparece o QR e o código do Pix. A confirmação do pagamento chega na hora."
                      : "Na próxima tela você paga no cartão, na página segura do Asaas."}
                  </p>
                )}
              </>
            ) : (
              <p className="mt-4 flex items-center gap-2 rounded-2xl border border-white/10 bg-surface/70 p-4 text-sm text-steel-300">
                <Banknote className="h-5 w-5 flex-none text-electric" />
                Pagamento na barbearia, na hora do atendimento.
              </p>
            )}
          </section>
        )}
      </div>

      {/* Resumo */}
      <aside className="lg:sticky lg:top-24 lg:self-start">
        <div className="glass rounded-2xl p-5">
          <div className="flex items-center justify-between">
            <h3 className="label text-steel-300">Resumo</h3>
            {isSub && (
              <span className="label inline-flex items-center gap-1.5 rounded-full bg-royal-grad px-2.5 py-1.5 text-white">
                <Crown className="h-3 w-3" />
                {plan!.name.replace("Plano ", "")}
              </span>
            )}
          </div>

          <div className="mt-4 space-y-2.5">
            {chosen.length === 0 ? (
              <p className="text-sm text-steel-400">
                Selecione ao menos um serviço para começar.
              </p>
            ) : (
              chosen.map((s) => {
                const covered = cobre(s.id);
                return (
                  <div
                    key={s.id}
                    className="flex items-center justify-between gap-3 text-sm"
                  >
                    <span className="text-steel-200">
                      {s.name}
                      {!covered && turnoDe(s) && (
                        <span className="ml-1.5 text-xs text-amber-200/90">
                          · preço {turnoDe(s)!.label ? `de ${turnoDe(s)!.label.toLowerCase()}` : "do turno"}
                        </span>
                      )}
                    </span>
                    <span
                      className={`flex-none font-semibold tabular-nums ${
                        covered ? "text-electric" : "text-white"
                      }`}
                    >
                      {covered ? "Incluso" : formatBRL(precoDe(s))}
                    </span>
                  </div>
                );
              })
            )}
          </div>

          <div className="mt-4 space-y-2 border-t border-white/8 pt-4 text-sm">
            <div className="flex items-center gap-2 text-steel-300">
              <Sparkles className="h-4 w-4 flex-none text-electric" />
              {barber ? barber.name : "Primeiro barbeiro disponível"}
            </div>
            {selectedDay && (
              <div className="flex items-center gap-2 text-steel-300">
                <CalendarDays className="h-4 w-4 flex-none text-electric" />
                <span>
                  <span className="capitalize">{selectedDay.weekday}</span>,{" "}
                  {selectedDay.dayLabel}
                </span>
              </div>
            )}
            {time && (
              <div className="flex items-center gap-2 text-steel-300">
                <Clock className="h-4 w-4 flex-none text-electric" />
                {time}
                {totalMin > 0 && (
                  <span className="text-steel-400">
                    · {formatDuration(totalMin)}
                  </span>
                )}
              </div>
            )}
          </div>

          <div className="mt-4 border-t border-white/8 pt-4">
            <div className="flex items-end justify-between">
              <span className="label text-steel-400">Total</span>
              <span className="font-display text-3xl text-white">
                {tudoIncluso ? "Incluso no plano" : formatBRL(totalCents)}
              </span>
            </div>
            {outroFone && chosen.length > 0 && (
              <p className="mt-2 text-xs text-amber-200">
                O plano vale só para o seu WhatsApp: com outro número, o horário sai como avulso.
              </p>
            )}
            {deNoite && chosen.length > 0 && (
              <p className="mt-2 text-xs text-amber-200">
                {semNoite ? "Mensalista marca só antes das " : "O plano não cobre horários a partir das "}
                {String(Math.floor(noiteMensalista! / 60)).padStart(2, "0")}:
                {String(noiteMensalista! % 60).padStart(2, "0")}
                {semNoite ? ". Escolha um horário mais cedo." : ": à noite sai como avulso."}
              </p>
            )}
            {!deNoite && estourouLimite && chosen.some((s) => plan?.covers.some((c) => c.id === s.id)) && (
              <p className="mt-2 text-xs text-amber-200">
                {semExtras
                  ? `Você já usou os ${limite} atendimentos do plano deste período${renovaEm ? ` (renovam em ${renovaEm})` : ""}: este sai como avulso${descontoMensalista > 0 ? `, com ${descontoMensalista}% de desconto de mensalista` : ""}.`
                  : `Você já usou os ${limite} atendimentos do plano neste período: este usa 1 dos seus ${extrasSaldo} atendimentos extras.`}
              </p>
            )}
            {!semExtras && !deNoite && foraDaCota.length > 0 && (
              <p className="mt-2 text-xs text-amber-200">
                {foraDaCota.map((s) => s.name).join(", ")}: a cota do seu plano neste período já foi usada — sai como avulso{descontoMensalista > 0 ? `, com ${descontoMensalista}% de desconto de mensalista` : ""}.
              </p>
            )}
          </div>

          {error && (
            <p
              role="alert"
              className="mt-4 flex items-start gap-2 rounded-xl border border-red-400/30 bg-red-400/10 px-3.5 py-3 text-sm text-red-200"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 flex-none" />
              {error}
            </p>
          )}

          <button
            type="button"
            onClick={confirm}
            disabled={!canConfirm}
            className="btn-royal label mt-5 inline-flex w-full items-center justify-center gap-2 rounded-full py-4 text-white disabled:cursor-not-allowed disabled:opacity-40"
          >
            {pending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ArrowRight className="h-4 w-4" />
            )}
            {online ? "Confirmar e pagar" : "Confirmar agendamento"}
          </button>
          {!canConfirm && !pending && (
            <p className="mt-2.5 text-center text-xs text-steel-400">
              {cobra && cobrancaOnline
                ? pagamento === null
                  ? "Complete os passos e escolha como pagar."
                  : "Complete os passos para confirmar."
                : "Complete os 3 passos para confirmar."}
            </p>
          )}
        </div>
      </aside>
    </div>
  );
}

function StepTitle({ n, title }: { n: number; title: string }) {
  return (
    <h2 className="label flex items-center gap-2.5 text-steel-300">
      <span className="grid h-5 w-5 place-items-center rounded-md bg-electric/15 text-[10px] text-electric">
        {n}
      </span>
      {title}
    </h2>
  );
}

function ChipButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`label inline-flex items-center gap-1.5 rounded-full px-4 py-2.5 transition-all ${
        active
          ? "btn-royal text-white"
          : "border border-white/10 bg-surface/70 text-steel-300 hover:border-electric/40 hover:text-white"
      }`}
    >
      {children}
    </button>
  );
}

function Field({
  label,
  value,
  onChange,
  placeholder,
  type = "text",
  autoComplete,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  type?: string;
  autoComplete?: string;
}) {
  return (
    <label className="block">
      <span className="label mb-2 block text-steel-400">{label}</span>
      <input
        type={type}
        value={value}
        autoComplete={autoComplete}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full rounded-xl border border-white/10 bg-surface-2 px-4 py-3.5 text-white outline-none transition-colors placeholder:text-steel-400/60 focus:border-electric/60 focus:ring-2 focus:ring-electric/20"
      />
    </label>
  );
}
