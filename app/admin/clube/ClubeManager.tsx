"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  ChevronLeft,
  ChevronRight,
  Crown,
  Gem,
  Banknote,
  Link2,
  Loader2,
  Phone,
  Plus,
  RefreshCw,
  TrendingUp,
  Users,
} from "lucide-react";
import { Card, Feedback, notify, type Msg } from "@/components/admin/Feedback";
import { PlanRequests, type RequestRow } from "../PlanRequests";
import { PlanoForm, NovoPlano, type PlanoEditavel, type PlanoServico } from "../PlanoForm";
import { formatBRL } from "@/lib/money";
import { formatPhone } from "@/lib/phone";
import { subscriptionStatus } from "@/lib/status";
import {
  ajustarExtras,
  cancelSubscription,
  darBaixaMensalidade,
  createSubscriptionCharge,
  renewSubscription,
  subscribeClient,
} from "../actions";

type Assinante = {
  subscriptionId: number;
  userId: number;
  name: string;
  phone: string;
  phonePending: boolean;
  planId: number;
  planName: string;
  status: string;
  cycle: string;
  monthlyCents: number;
  startedAt: string;
  renewsAt: string;
  vencida: boolean;
  /** Cancelou pelo app: usa até o fim do ciclo e não renova. */
  saindo: boolean;
  /** Atendimentos por mês do plano (null = sem limite). */
  limiteMensal: number | null;
  /** Atendimentos do plano já feitos/marcados neste mês. */
  usadosNoMes: number;
  /** Extras liberados pelo admin que ainda sobram. */
  extrasSaldo: number;
  extrasLiberados: number;
  /** Paga no cartão recorrente do Asaas (cobrado sozinho). */
  cartaoAutomatico: boolean;
};

type Resumo = {
  mrrCents: number;
  ativos: number;
  vencidos: number;
  cancelados: number;
  vencendo: number;
  porPlano: { planId: number; name: string; ativos: number; mrrCents: number }[];
};

const SITUACOES = [
  { valor: "ativos", label: "Ativos" },
  { valor: "vencidos", label: "Vencidos" },
  { valor: "cancelados", label: "Cancelados" },
  { valor: "todos", label: "Todos" },
] as const;

type Situacao = (typeof SITUACOES)[number]["valor"];

function urlDoClube(a: {
  situacao: Situacao;
  planId: number | null;
  busca: string;
  pagina: number;
}) {
  const p = new URLSearchParams();
  if (a.situacao !== "ativos") p.set("situacao", a.situacao);
  if (a.planId) p.set("plano", String(a.planId));
  if (a.busca) p.set("q", a.busca);
  if (a.pagina > 1) p.set("pagina", String(a.pagina));
  const qs = p.toString();
  return qs ? `/admin/clube?${qs}` : "/admin/clube";
}

export type Atrasado = {
  userId: number;
  name: string;
  phone: string;
  phonePending: boolean;
  planName: string;
  /** Valor do ciclo em aberto. */
  valorCents: number;
  venceu: string;
  dias: number;
  cartaoAutomatico: boolean;
};

export function ClubeManager({
  resumo,
  atrasados = [],
  pedidos,
  planos,
  servicos,
  assinantes,
  situacao,
  planId,
  busca,
  pagina,
  porPagina,
  total,
  cobrancaOnline,
}: {
  resumo: Resumo;
  /** Membros com a mensalidade vencida, para dar baixa em quem pagou por fora. */
  atrasados?: Atrasado[];
  pedidos: RequestRow[];
  planos: PlanoEditavel[];
  servicos: PlanoServico[];
  assinantes: Assinante[];
  situacao: Situacao;
  planId: number | null;
  busca: string;
  pagina: number;
  porPagina: number;
  total: number;
  /** Cobrança online (Asaas) ligada: só então existe o botão "Cobrar". */
  cobrancaOnline: boolean;
}) {
  const router = useRouter();
  const [navegando, start] = useTransition();
  const [verDesativados, setVerDesativados] = useState(false);
  const estado = { situacao, planId, busca, pagina };
  const ativos = planos.filter((p) => p.active);
  const desativados = planos.filter((p) => !p.active);

  function aplicar(mudanca: Partial<typeof estado>) {
    start(() => router.push(urlDoClube({ ...estado, pagina: 1, ...mudanca })));
  }

  const primeiro = total === 0 ? 0 : (pagina - 1) * porPagina + 1;
  const ultimo = Math.min(pagina * porPagina, total);
  const ultimaPagina = Math.max(1, Math.ceil(total / porPagina));

  return (
    <div className="space-y-5">
      <div>
        <h1 className="font-display text-3xl text-white sm:text-4xl">Clube VIP</h1>
        <p className="mt-1.5 text-sm text-steel-400">
          As assinaturas: pedidos que chegam pelo site, membros, renovações e
          os planos que aparecem na vitrine.
        </p>
      </div>
      {/* ── Resumo ── */}
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <Numero
          icon={<TrendingUp className="h-4 w-4 sm:h-5 sm:w-5" />}
          valor={formatBRL(resumo.mrrCents)}
          rotulo="Entra por mês"
          dica="Soma dos planos ativos"
        />
        <Numero
          icon={<Users className="h-4 w-4 sm:h-5 sm:w-5" />}
          valor={String(resumo.ativos)}
          rotulo="Membros ativos"
          dica={`${resumo.vencendo} renova(m) em 7 dias`}
        />
        <a href="#atrasados" className="block rounded-2xl transition-colors hover:ring-1 hover:ring-electric/40">
          <Numero
            icon={<Crown className="h-4 w-4 sm:h-5 sm:w-5" />}
            valor={String(resumo.vencidos)}
            rotulo="Planos vencidos"
            dica={resumo.vencidos > 0 ? "Toque para ver e dar baixa" : "Ninguém em atraso"}
          />
        </a>
        <Numero
          icon={<Gem className="h-4 w-4 sm:h-5 sm:w-5" />}
          valor={String(resumo.cancelados)}
          rotulo="Cancelados"
          dica="Histórico do clube"
        />
      </div>

      <div id="atrasados" className="scroll-mt-24">
        <Card
          title="Mensalidades em atraso"
          desc="Quem está com o plano vencido. Recebeu em dinheiro, no Pix ou na maquininha? Dê baixa aqui: o pagamento fica anotado e o plano renova na hora."
          icon={<Banknote className="h-5 w-5" />}
        >
          {atrasados.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-white/10 px-4 py-6 text-center text-sm text-steel-400">
              Ninguém em atraso. Todos os membros estão com o plano em dia.
            </p>
          ) : (
            <>
              <p className="mb-3 text-sm text-steel-300">
                {atrasados.length} membro(s) devendo{" "}
                <span className="font-semibold text-white">
                  {formatBRL(atrasados.reduce((t, a) => t + a.valorCents, 0))}
                </span>
              </p>
              <ul className="space-y-2.5">
                {atrasados.map((a) => (
                  <AtrasadoRow key={a.userId} a={a} />
                ))}
              </ul>
            </>
          )}
        </Card>
      </div>

      {resumo.porPlano.length > 0 && (
        <Card title="Por plano" desc="Quantos membros e quanto cada plano traz por mês.">
          <ul className="space-y-2">
            {resumo.porPlano.map((p) => (
              <li
                key={p.planId}
                className="flex flex-wrap items-center gap-3 rounded-2xl border border-white/6 bg-white/[0.02] px-3.5 py-3"
              >
                {/* No celular o nome fica com a linha inteira: espremido
                    entre a contagem e o valor virava "Plan…". */}
                <span className="w-full truncate font-medium text-white sm:w-auto sm:min-w-0 sm:flex-1">
                  {p.name}
                </span>
                <span className="mr-auto text-xs text-steel-400 sm:mr-0">
                  {p.ativos} membro(s)
                </span>
                <span className="font-display text-base text-white">
                  {formatBRL(p.mrrCents)}
                  <span className="ml-1 text-xs text-steel-400">/mês</span>
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}

      {pedidos.length > 0 && <PlanRequests requests={pedidos} />}

      {/* ── Planos ── */}
      <Card
        title="Planos e valores"
        desc="O que você salvar aqui aparece na hora na vitrine e no agendamento. Os serviços marcados saem sem cobrança para o membro."
        icon={<Gem className="h-5 w-5" />}
      >
        <div className="space-y-5">
          {ativos.map((p) => (
            <PlanoForm key={p.id} plan={p} services={servicos} />
          ))}
        </div>

        {/* Desativado não aparece na vitrine, mas continua aqui: é assim
            que dá para voltar atrás. */}
        {desativados.length > 0 && (
          <div className="mt-5 border-t border-white/8 pt-5">
            <button
              type="button"
              onClick={() => setVerDesativados((v) => !v)}
              className="label inline-flex items-center gap-1.5 text-steel-300 hover:text-white"
            >
              {verDesativados ? "Esconder" : "Ver"} {desativados.length} plano(s)
              desativado(s)
              <ChevronRight
                className={`h-3.5 w-3.5 transition-transform ${
                  verDesativados ? "rotate-90" : ""
                }`}
              />
            </button>
            {verDesativados && (
              <div className="mt-4 space-y-5">
                <p className="text-sm text-steel-400">
                  Estes planos não aparecem na vitrine. Ligue “Disponível para
                  assinar” e salve para voltar a vender.
                </p>
                {desativados.map((p) => (
                  <PlanoForm key={p.id} plan={p} services={servicos} />
                ))}
              </div>
            )}
          </div>
        )}

        <div className="mt-5 border-t border-white/8 pt-5">
          <NovoPlano services={servicos} />
        </div>
        <Link
          href="/planos"
          className="label mt-4 inline-flex items-center gap-1.5 text-electric hover:underline"
        >
          Ver a vitrine como o cliente vê
          <ChevronRight className="h-3.5 w-3.5" />
        </Link>
      </Card>

      {/* ── Assinantes ── */}
      <Card
        title="Membros do clube"
        desc={
          total === 0
            ? "Ninguém nesta lista por enquanto."
            : `Mostrando ${primeiro}–${ultimo} de ${total}`
        }
        icon={<Users className="h-5 w-5" />}
      >
        <Busca inicial={busca} onBuscar={(t) => aplicar({ busca: t })} />

        <div className="mb-4 flex flex-wrap items-center gap-1.5">
          {SITUACOES.map((s) => (
            <button
              key={s.valor}
              type="button"
              onClick={() => aplicar({ situacao: s.valor })}
              aria-pressed={situacao === s.valor}
              className={`label rounded-full border px-3 py-2 transition-colors ${
                situacao === s.valor
                  ? "border-electric/45 bg-electric/12 text-electric"
                  : "border-white/10 text-steel-300 hover:border-white/25 hover:text-white"
              }`}
            >
              {s.label}
            </button>
          ))}
          <label className="ml-auto flex items-center gap-2 text-xs text-steel-400">
            Plano
            <select
              value={planId ?? ""}
              onChange={(e) =>
                aplicar({ planId: e.target.value ? Number(e.target.value) : null })
              }
              aria-label="Filtrar por plano"
              className="rounded-xl border border-white/10 bg-surface-2 px-3 py-2 text-sm text-white outline-none [color-scheme:dark] focus:border-electric/60"
            >
              <option value="">Todos</option>
              {planos.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        </div>

        {assinantes.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-white/10 px-4 py-8 text-center text-sm text-steel-400">
            Nenhum membro encontrado.
          </p>
        ) : (
          <ul className={`space-y-2 ${navegando ? "opacity-60" : ""}`}>
            {assinantes.map((a) => (
              <LinhaAssinante key={a.subscriptionId} assinante={a} planos={planos} cobrancaOnline={cobrancaOnline} />
            ))}
          </ul>
        )}

        {total > porPagina && (
          <nav
            aria-label="Páginas de membros"
            className="mt-4 flex flex-wrap items-center justify-center gap-3 border-t border-white/8 pt-4 sm:justify-between"
          >
            <PaginaBtn
              href={urlDoClube({ ...estado, pagina: pagina - 1 })}
              desabilitado={pagina <= 1}
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              Anterior
            </PaginaBtn>
            <span className="order-first w-full text-center text-xs text-steel-400 sm:order-none sm:w-auto">
              Página {pagina} de {ultimaPagina}
            </span>
            <PaginaBtn
              href={urlDoClube({ ...estado, pagina: pagina + 1 })}
              desabilitado={pagina >= ultimaPagina}
            >
              Próxima
              <ChevronRight className="h-3.5 w-3.5" />
            </PaginaBtn>
          </nav>
        )}
      </Card>
    </div>
  );
}

const FORMAS_BAIXA = [
  { valor: "DINHEIRO", label: "Dinheiro" },
  { valor: "PIX_BALCAO", label: "Pix" },
  { valor: "CARTAO_BALCAO", label: "Cartão" },
] as const;

function AtrasadoRow({ a }: { a: Atrasado }) {
  const [aberto, setAberto] = useState(false);
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<Msg | null>(null);

  function baixar(forma: (typeof FORMAS_BAIXA)[number]["valor"]) {
    setMsg(null);
    start(async () => {
      const r = await darBaixaMensalidade({ userId: a.userId, forma });
      setMsg(notify(r, "Baixa registrada."));
      if (r.ok) setAberto(false);
    });
  }

  return (
    <li className="rounded-2xl border border-amber-400/25 bg-amber-400/[0.05] p-3.5" data-ocupado={aberto ? "" : undefined}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-[55%]">
          <Link href={`/admin/clientes/${a.userId}`} className="block truncate font-medium text-white hover:text-electric">
            {a.name}
          </Link>
          <p className="mt-0.5 text-xs text-steel-300">
            {a.planName.replace("Plano ", "")} · <span className="font-semibold text-white">{formatBRL(a.valorCents)}</span>
          </p>
          <p className="mt-0.5 text-xs text-amber-200">
            Venceu {a.venceu} · {a.dias === 0 ? "hoje" : a.dias === 1 ? "há 1 dia" : `há ${a.dias} dias`}
            {a.cartaoAutomatico ? " · cartão automático" : ""}
          </p>
        </div>
        <div className="flex w-full flex-wrap items-center justify-end gap-1.5 sm:w-auto sm:flex-none">
          {!a.phonePending && (
            <a
              href={`https://wa.me/55${a.phone}`}
              target="_blank"
              rel="noreferrer"
              className="label inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-white/12 px-3.5 text-steel-300 hover:border-electric/45 hover:text-white"
            >
              <Phone className="h-3.5 w-3.5" />
              WhatsApp
            </a>
          )}
          <button
            type="button"
            onClick={() => setAberto((v) => !v)}
            disabled={pending}
            className="label inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-emerald-400/50 bg-emerald-400/15 px-4 text-emerald-100 disabled:opacity-50"
          >
            {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Banknote className="h-3.5 w-3.5" />}
            {aberto ? "Fechar" : "Dar baixa"}
          </button>
        </div>
      </div>
      {aberto && (
        <div className="mt-3 border-t border-white/10 pt-3">
          <p className="text-sm text-steel-200">
            Como {a.name.split(" ")[0]} pagou os {formatBRL(a.valorCents)}?
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {FORMAS_BAIXA.map((f) => (
              <button
                key={f.valor}
                type="button"
                disabled={pending}
                onClick={() => baixar(f.valor)}
                className="label inline-flex min-h-[44px] items-center rounded-full border border-white/15 px-4 text-white hover:border-emerald-400/60 disabled:opacity-50"
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
      )}
      {msg && (
        <div className="mt-2">
          <Feedback msg={msg} />
        </div>
      )}
    </li>
  );
}

function Numero({
  icon,
  valor,
  rotulo,
  dica,
}: {
  icon: React.ReactNode;
  valor: string;
  rotulo: string;
  dica: string;
}) {
  return (
    <div className="glass h-full rounded-2xl p-4 sm:p-5">
      <span className="grid h-9 w-9 place-items-center rounded-xl border border-electric/25 bg-electric/10 text-electric sm:h-10 sm:w-10">
        {icon}
      </span>
      <div className="mt-3 font-display text-xl text-white sm:mt-4 sm:text-2xl">
        {valor}
      </div>
      <div className="mt-1 text-[13px] text-steel-400 sm:text-sm">{rotulo}</div>
      <div className="mt-1 text-[11px] leading-snug text-steel-400/80 sm:text-xs">
        {dica}
      </div>
    </div>
  );
}

function LinhaAssinante({
  assinante,
  planos,
  cobrancaOnline,
}: {
  assinante: Assinante;
  planos: PlanoEditavel[];
  cobrancaOnline: boolean;
}) {
  const [msg, setMsg] = useState<Msg>(null);
  const [cobranca, setCobranca] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const st = subscriptionStatus[assinante.status];

  const [trocando, setTrocando] = useState(false);
  const [liberando, setLiberando] = useState(false);
  const [qtdExtras, setQtdExtras] = useState("4");

  function extras(sinal: 1 | -1) {
    const n = Math.floor(Number(qtdExtras));
    if (!Number.isFinite(n) || n <= 0) {
      setMsg({ ok: false, text: "Informe quantos atendimentos." });
      return;
    }
    setMsg(null);
    start(async () => {
      const r = await ajustarExtras(assinante.userId, sinal * n);
      setMsg(notify(r, "Pronto."));
      if (r.ok) setLiberando(false);
    });
  }
  const [novoPlano, setNovoPlano] = useState(String(assinante.planId));
  const [novoCiclo, setNovoCiclo] = useState<"MENSAL" | "ANUAL">(
    assinante.cycle === "ANUAL" ? "ANUAL" : "MENSAL"
  );

  /**
   * Mudar de plano é assinar de novo: a ação encerra a assinatura atual e
   * abre outra, então o histórico guarda os dois — útil para saber desde
   * quando a pessoa é do Gold.
   */
  function trocar() {
    setMsg(null);
    start(async () => {
      const res = await subscribeClient({
        userId: assinante.userId,
        planId: Number(novoPlano),
        cycle: novoCiclo,
      });
      setMsg(notify(res, "Plano trocado."));
      if (res.ok) setTrocando(false);
    });
  }

  function renovar() {
    // Cada toque soma um ciclo: dois toques davam dois meses de graça.
    const periodo = assinante.cycle === "ANUAL" ? "um ano" : "um mês";
    const aviso = assinante.saindo
      ? `${assinante.name} pediu para cancelar no fim do ciclo. Registrar o pagamento desfaz o pedido e soma mais ${periodo}. Continuar?`
      : `Registrar o pagamento de ${assinante.name}? O plano ganha mais ${periodo}.`;
    if (!confirm(aviso)) return;
    setMsg(null);
    start(async () => {
      setMsg(notify(await renewSubscription(assinante.userId), "Renovação registrada."));
    });
  }

  function cancelar() {
    // Cancelar encerra o plano na hora e solta o horário fixo: um clique
    // sem querer não pode fazer isso.
    if (!confirm(`Cancelar o plano de ${assinante.name}? Os benefícios e o horário fixo saem na hora.`)) return;
    setMsg(null);
    start(async () => {
      setMsg(notify(await cancelSubscription(assinante.userId), "Plano cancelado."));
    });
  }

  function cobrar() {
    setMsg(null);
    start(async () => {
      const r = await createSubscriptionCharge(assinante.userId);
      if (r.ok) setCobranca(r.url);
      else setMsg({ ok: false, text: r.error });
    });
  }

  return (
    <li className="rounded-2xl border border-white/6 bg-white/[0.02] p-3.5">
      <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
        <span className="grid h-10 w-10 flex-none place-items-center rounded-full bg-royal-grad font-display text-base text-white">
          {assinante.name.charAt(0)}
        </span>
        <div className="min-w-0 flex-1 basis-[55%]">
          <Link
            href={`/admin/clientes/${assinante.userId}`}
            className="block truncate font-medium text-white hover:text-electric"
          >
            {assinante.name}
          </Link>
          {assinante.phonePending ? (
            <span className="mt-0.5 flex items-center gap-1 text-xs text-amber-300">
              <Phone className="h-3 w-3 flex-none" />
              Sem telefone
            </span>
          ) : (
            <a
              href={`https://wa.me/55${assinante.phone}`}
              target="_blank"
              rel="noreferrer"
              className="mt-0.5 flex w-fit items-center gap-1 text-xs text-steel-400 transition-colors hover:text-electric"
            >
              <Phone className="h-3 w-3 flex-none" />
              {formatPhone(assinante.phone)}
            </a>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="label inline-flex items-center gap-1 rounded-full bg-electric/10 px-2.5 py-1.5 text-electric">
              <Crown className="h-3 w-3" />
              {assinante.planName.replace("Plano ", "")}
            </span>
            <span className={`label rounded-full px-2.5 py-1.5 ${st?.cls ?? ""}`}>
              {st?.label ?? assinante.status}
            </span>
            {assinante.status !== "CANCELADA" && (
              <span
                className={`label rounded-full px-2.5 py-1.5 ${
                  assinante.limiteMensal !== null && assinante.usadosNoMes >= assinante.limiteMensal
                    ? "bg-amber-400/15 text-amber-200"
                    : "bg-white/8 text-steel-200"
                }`}
                title="Atendimentos do plano no período pago (do vencimento ao próximo)"
              >
                {assinante.limiteMensal !== null
                  ? `${Math.min(assinante.usadosNoMes, assinante.limiteMensal)} de ${assinante.limiteMensal} no período`
                  : `${assinante.usadosNoMes} no período`}
              </span>
            )}
            {assinante.cartaoAutomatico && (
              <span className="label rounded-full bg-electric/10 px-2.5 py-1.5 text-electric" title="Cobrado sozinho no cartão a cada ciclo">
                Cartão automático
              </span>
            )}
            {assinante.extrasSaldo > 0 && (
              <span className="label rounded-full bg-emerald-400/15 px-2.5 py-1.5 text-emerald-200">
                +{assinante.extrasSaldo} extra{assinante.extrasSaldo > 1 ? "s" : ""}
              </span>
            )}
            <span className="text-xs text-steel-400">
              {assinante.cycle === "ANUAL" ? "Anual" : "Mensal"} ·{" "}
              {formatBRL(assinante.monthlyCents)}/mês ·{" "}
              {assinante.status === "CANCELADA"
                ? `assinou em ${assinante.startedAt}`
                : `${assinante.vencida ? "venceu" : assinante.saindo ? "cancela em" : "renova"} ${assinante.renewsAt}`}
            </span>
          </div>
        </div>
        <div className="flex w-full flex-wrap items-center justify-end gap-1.5 sm:w-auto sm:flex-none">
          {assinante.status !== "CANCELADA" && (
            <>
              <button
                type="button"
                onClick={renovar}
                disabled={pending}
                title="Registrar o pagamento do ciclo e estender o plano"
                className="label inline-flex items-center gap-1.5 rounded-full border border-electric/40 bg-electric/10 px-3 py-2 text-electric disabled:opacity-50"
              >
                {pending ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <RefreshCw className="h-3 w-3" />
                )}
                Renovar
              </button>
              {cobranca ? (
                <a
                  href={cobranca}
                  target="_blank"
                  rel="noreferrer"
                  className="label inline-flex items-center gap-1.5 rounded-full border border-neon/40 bg-neon/10 px-3 py-2 text-neon"
                >
                  <Link2 className="h-3 w-3" />
                  Abrir cobrança
                </a>
              ) : cobrancaOnline ? (
                <button
                  type="button"
                  onClick={cobrar}
                  disabled={pending}
                  title="Gerar link de pagamento do próximo ciclo"
                  className="label inline-flex items-center gap-1.5 rounded-full border border-white/12 px-3 py-2 text-steel-300 hover:border-electric/45 hover:text-white disabled:opacity-50"
                >
                  <Link2 className="h-3 w-3" />
                  Cobrar
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => setLiberando((v) => !v)}
                title="Liberar mais atendimentos para este membro"
                className="label inline-flex items-center gap-1.5 rounded-full border border-emerald-400/40 bg-emerald-400/10 px-3 py-2 text-emerald-200"
              >
                <Plus className="h-3 w-3" />
                Extras
              </button>
              <button
                type="button"
                onClick={() => setTrocando((v) => !v)}
                className="label rounded-full border border-white/12 px-3 py-2 text-steel-300 hover:border-electric/45 hover:text-white"
              >
                {trocando ? "Fechar" : "Trocar plano"}
              </button>
              {(assinante.status === "ATIVA" || assinante.status === "INADIMPLENTE") && (
                <button
                  type="button"
                  onClick={cancelar}
                  disabled={pending}
                  className="label rounded-full border border-white/12 px-3 py-2 text-steel-300 hover:border-red-400/50 hover:text-red-200 disabled:opacity-50"
                >
                  Cancelar
                </button>
              )}
            </>
          )}
          <Link
            href={`/admin/clientes/${assinante.userId}`}
            className="label inline-flex items-center gap-1 rounded-full border border-white/12 px-3 py-2 text-steel-300 hover:border-electric/40 hover:text-white"
          >
            Ficha
            <ChevronRight className="h-3.5 w-3.5" />
          </Link>
        </div>
      </div>
      {liberando && (
        <div className="mt-3 border-t border-white/8 pt-3">
          <p className="text-sm text-white">Atendimentos extras para {assinante.name.split(" ")[0]}</p>
          <p className="mt-1 text-xs text-steel-400">
            Valem quando acabam os {assinante.limiteMensal ?? "atendimentos"} do mês e não vencem. Ex.: pagou a mais, libere 12.
            {" "}Liberados até hoje: {assinante.extrasLiberados} · sobrando: {assinante.extrasSaldo}.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              type="number"
              min={1}
              max={500}
              inputMode="numeric"
              value={qtdExtras}
              onChange={(e) => setQtdExtras(e.target.value)}
              aria-label="Quantidade de atendimentos extras"
              className="w-20 rounded-xl border border-white/10 bg-surface-2 px-3 py-2.5 text-center text-white outline-none focus:border-electric/60"
            />
            <button
              type="button"
              onClick={() => extras(1)}
              disabled={pending}
              className="btn-royal label inline-flex items-center gap-1.5 rounded-xl px-4 py-2.5 text-white disabled:opacity-50"
            >
              {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
              Liberar
            </button>
            {assinante.extrasSaldo > 0 && (
              <button
                type="button"
                onClick={() => extras(-1)}
                disabled={pending}
                className="label rounded-xl border border-white/12 px-4 py-2.5 text-steel-300 disabled:opacity-50"
              >
                Tirar
              </button>
            )}
          </div>
        </div>
      )}
      {trocando && (
        <div className="mt-3 grid gap-3 border-t border-white/8 pt-3 sm:grid-cols-[1fr_1fr_auto]">
          <label className="block">
            <span className="label mb-2 block text-steel-400">Plano</span>
            <select
              value={novoPlano}
              onChange={(e) => setNovoPlano(e.target.value)}
              aria-label="Novo plano"
              className="w-full rounded-xl border border-white/10 bg-surface-2 px-4 py-3 text-white outline-none [color-scheme:dark] focus:border-electric/60"
            >
              {/* Plano desligado não se vende mais: só aparece se for o atual. */}
              {planos
                .filter((p) => p.active || p.id === assinante.planId)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.active ? "" : " (desativado)"}
                  </option>
                ))}
            </select>
          </label>
          <label className="block">
            <span className="label mb-2 block text-steel-400">Ciclo</span>
            <select
              value={novoCiclo}
              onChange={(e) => setNovoCiclo(e.target.value as "MENSAL" | "ANUAL")}
              aria-label="Novo ciclo"
              className="w-full rounded-xl border border-white/10 bg-surface-2 px-4 py-3 text-white outline-none [color-scheme:dark] focus:border-electric/60"
            >
              <option value="MENSAL">Mensal</option>
              <option value="ANUAL">Anual</option>
            </select>
          </label>
          <div className="flex items-end">
            <button
              type="button"
              onClick={trocar}
              disabled={pending}
              className="btn-royal label inline-flex w-full items-center justify-center gap-2 rounded-xl px-5 py-3 text-white disabled:opacity-50"
            >
              {pending && <Loader2 className="h-4 w-4 animate-spin" />}
              Confirmar troca
            </button>
          </div>
        </div>
      )}
      <Feedback msg={msg} />
    </li>
  );
}

function Busca({
  inicial,
  onBuscar,
}: {
  inicial: string;
  onBuscar: (termo: string) => void;
}) {
  const [q, setQ] = useState(inicial);
  const [pending, start] = useTransition();
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        start(() => onBuscar(q.trim()));
      }}
      className="mb-4 flex gap-2"
    >
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Buscar membro por nome ou telefone…"
        aria-label="Buscar membro"
        className="w-full rounded-xl border border-white/10 bg-surface-2 px-4 py-3 text-white outline-none placeholder:text-steel-400/60 focus:border-electric/60"
      />
      <button
        type="submit"
        disabled={pending}
        className="btn-royal label flex-none rounded-xl px-5 text-white disabled:opacity-50"
      >
        {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Buscar"}
      </button>
      {inicial && (
        <button
          type="button"
          onClick={() => {
            setQ("");
            start(() => onBuscar(""));
          }}
          className="label flex-none rounded-xl border border-white/12 px-4 text-steel-300 hover:text-white"
        >
          Limpar
        </button>
      )}
    </form>
  );
}

function PaginaBtn({
  href,
  desabilitado,
  children,
}: {
  href: string;
  desabilitado: boolean;
  children: React.ReactNode;
}) {
  const classe =
    "label inline-flex items-center gap-1.5 rounded-full border px-4 py-2.5";
  if (desabilitado) {
    return (
      <span aria-disabled="true" className={`${classe} border-white/8 text-steel-400/50`}>
        {children}
      </span>
    );
  }
  return (
    <Link
      href={href}
      className={`${classe} border-white/12 text-steel-300 hover:border-electric/40 hover:text-white`}
    >
      {children}
    </Link>
  );
}
