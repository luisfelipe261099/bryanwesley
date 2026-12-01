"use client";

// Pedido do Bryan: no fim do mês ele paga a comissão dos barbeiros e quer
// registrar aqui, para o saldo de cada um zerar.

import { useState, useTransition } from "react";
import Link from "next/link";
import { FileText, Loader2, PiggyBank, Undo2, Wallet } from "lucide-react";
import { Feedback, notify, type Msg } from "@/components/admin/Feedback";
import { formatBRL, parseMoneyToCents } from "@/lib/money";
import { desfazerPagamentoBarbeiro, registrarPagamentoBarbeiro } from "../actions";

export type SaldoBarbeiro = {
  barberId: number;
  nome: string;
  ganhoCents: number;
  pagoCents: number;
  saldoCents: number;
  /** Guardado na barbearia, para pagar depois. */
  cofrinhoCents: number;
};

export type PagamentoFeito = {
  id: number;
  nome: string;
  valorCents: number;
  quando: string;
  obs: string | null;
  tipo: "PAGAMENTO" | "GUARDAR" | "RETIRAR";
  /** Nome do mês a que o lançamento se refere. */
  referencia: string | null;
};

export type MesesAcerto = { opcoes: { valor: string; label: string }[]; padrao: string };

const centsParaCampo = (c: number) => (Math.max(0, c) / 100).toFixed(2).replace(".", ",");

export function PagamentoBarbeiros({
  saldos,
  historico,
  meses,
}: {
  saldos: SaldoBarbeiro[];
  historico: PagamentoFeito[];
  meses: MesesAcerto;
}) {
  const total = saldos.reduce((t, s) => t + Math.max(0, s.saldoCents), 0);
  return (
    <div className="space-y-4">
      {saldos.length === 0 ? (
        <p className="rounded-2xl border border-dashed border-white/10 px-4 py-8 text-center text-sm text-steel-400">
          Nenhuma comissão lançada ainda.
        </p>
      ) : (
        <>
          <p className="text-sm text-steel-300">
            Total a pagar agora: <span className="font-semibold text-white">{formatBRL(total)}</span>
          </p>
          <ul className="space-y-2.5">
            {saldos.map((s) => (
              <Linha key={s.barberId} s={s} meses={meses} />
            ))}
          </ul>
        </>
      )}
      {historico.length > 0 && (
        <div className="border-t border-white/8 pt-4">
          <p className="label text-steel-400">Últimos lançamentos</p>
          <ul className="mt-2 divide-y divide-white/6">
            {historico.map((h) => (
              <Historico key={h.id} h={h} />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

type Modo = "PAGAMENTO" | "GUARDAR" | "RETIRAR";

const MODOS: { valor: Modo; label: string; campo: string }[] = [
  { valor: "PAGAMENTO", label: "Pagar agora", campo: "Valor pago (R$)" },
  { valor: "GUARDAR", label: "Guardar no cofrinho", campo: "Valor a guardar (R$)" },
  { valor: "RETIRAR", label: "Pagar do cofrinho", campo: "Valor tirado do cofrinho (R$)" },
];

function Linha({ s, meses }: { s: SaldoBarbeiro; meses: MesesAcerto }) {
  const [aberto, setAberto] = useState(false);
  const [referencia, setReferencia] = useState(meses.padrao);
  const [modo, setModo] = useState<Modo>("PAGAMENTO");
  const [valor, setValor] = useState(centsParaCampo(s.saldoCents));
  const [obs, setObs] = useState("");
  const [msg, setMsg] = useState<Msg | null>(null);
  const [pending, start] = useTransition();
  const cents = parseMoneyToCents(valor);
  const modos = MODOS.filter((m) => m.valor !== "RETIRAR" || s.cofrinhoCents > 0);

  function escolher(m: Modo) {
    setModo(m);
    setValor(centsParaCampo(m === "RETIRAR" ? s.cofrinhoCents : s.saldoCents));
    setMsg(null);
  }

  function abrir() {
    setObs("");
    setMsg(null);
    setReferencia(meses.padrao);
    escolher("PAGAMENTO");
    setAberto(true);
  }

  // O que acontece com os números se confirmar: a frase embaixo do campo.
  function previa() {
    if (cents <= 0) return null;
    if (modo === "RETIRAR") {
      const fica = s.cofrinhoCents - cents;
      return fica < 0
        ? `O cofrinho dele só tem ${formatBRL(s.cofrinhoCents)}.`
        : `Você entrega ${formatBRL(cents)} a ele. No cofrinho fica ${formatBRL(fica)}.`;
    }
    const sobra = s.saldoCents - cents;
    if (modo === "GUARDAR") {
      return sobra < 0
        ? `Ele só tem ${formatBRL(Math.max(0, s.saldoCents))} a receber.`
        : `Nenhum dinheiro sai agora: ${formatBRL(cents)} vão para o cofrinho (fica ${formatBRL(s.cofrinhoCents + cents)}) e o a receber ${sobra === 0 ? "zera" : `fica ${formatBRL(sobra)}`}.`;
    }
    return sobra === 0
      ? "O a receber fica zerado."
      : sobra > 0
        ? `Ainda fica ${formatBRL(sobra)} a receber (dá para guardar no cofrinho depois).`
        : `Paga ${formatBRL(-sobra)} a mais: fica como adiantamento e desconta do próximo.`;
  }

  function confirmar() {
    if (cents <= 0) return;
    const nomeRef = meses.opcoes.find((m) => m.valor === referencia)?.label ?? "";
    const pergunta =
      `(${nomeRef}) ` +
      (modo === "GUARDAR"
        ? `Guardar ${formatBRL(cents)} no cofrinho de ${s.nome}?`
        : modo === "RETIRAR"
          ? `Pagar ${formatBRL(cents)} do cofrinho de ${s.nome}?`
          : `Registrar o pagamento de ${formatBRL(cents)} para ${s.nome}?`);
    if (!confirm(pergunta)) return;
    setMsg(null);
    start(async () => {
      const r = await registrarPagamentoBarbeiro({ barberId: s.barberId, valorCents: cents, obs, tipo: modo, referencia });
      setMsg(notify(r, "Registrado."));
      if (r.ok) setAberto(false);
    });
  }

  const campo = MODOS.find((m) => m.valor === modo)!.campo;
  const texto = previa();
  const bloqueado =
    cents <= 0 || (modo === "GUARDAR" && cents > s.saldoCents) || (modo === "RETIRAR" && cents > s.cofrinhoCents);

  return (
    <li className="rounded-2xl border border-white/8 bg-white/[0.02] p-3.5" data-ocupado={aberto ? "" : undefined}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-[40%]">
          <p className="font-medium text-white">{s.nome}</p>
          <p className="mt-0.5 text-xs text-steel-400">
            Comissões {formatBRL(s.ganhoCents)} · já recebeu {formatBRL(s.pagoCents)}
          </p>
        </div>
        <div className="text-right">
          <p
            className={`font-display text-xl ${
              s.saldoCents > 0 ? "text-electric" : s.saldoCents < 0 ? "text-amber-200" : "text-steel-300"
            }`}
          >
            {formatBRL(Math.abs(s.saldoCents))}
          </p>
          <p className="text-xs text-steel-400">
            {s.saldoCents > 0 ? "a receber" : s.saldoCents < 0 ? "pago adiantado" : "zerado"}
          </p>
        </div>
        <div className="rounded-xl border border-pink-300/25 bg-pink-300/[0.07] px-3 py-1.5 text-right">
          <p className="flex items-center justify-end gap-1.5 font-display text-lg text-pink-100">
            <PiggyBank className="h-4 w-4" />
            {formatBRL(s.cofrinhoCents)}
          </p>
          <p className="text-xs text-pink-200/70">no cofrinho</p>
        </div>
        <div className="flex w-full flex-wrap justify-end gap-1.5 sm:w-auto">
          <Link
            href={`/admin/relatorios/extrato/${s.barberId}`}
            className="label inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-white/12 px-4 text-steel-200 hover:border-electric/45 hover:text-white"
          >
            <FileText className="h-3.5 w-3.5" />
            Detalhes
          </Link>
          <button
            type="button"
            onClick={() => (aberto ? setAberto(false) : abrir())}
            className="label inline-flex min-h-[44px] items-center gap-1.5 rounded-full border border-emerald-400/50 bg-emerald-400/15 px-4 text-emerald-100"
          >
            <Wallet className="h-3.5 w-3.5" />
            {aberto ? "Fechar" : "Acertar"}
          </button>
        </div>
      </div>
      {aberto && (
        <div className="mt-3 border-t border-white/10 pt-3">
          <div className="flex flex-wrap gap-2">
            {modos.map((m) => (
              <button
                key={m.valor}
                type="button"
                onClick={() => escolher(m.valor)}
                aria-pressed={modo === m.valor}
                className={`label inline-flex min-h-[44px] items-center gap-1.5 rounded-full border px-4 ${
                  modo === m.valor
                    ? m.valor === "PAGAMENTO"
                      ? "border-emerald-400/70 bg-emerald-400/20 text-emerald-50"
                      : "border-pink-300/70 bg-pink-300/20 text-pink-50"
                    : "border-white/12 text-steel-300"
                }`}
              >
                {m.valor === "PAGAMENTO" ? <Wallet className="h-3.5 w-3.5" /> : <PiggyBank className="h-3.5 w-3.5" />}
                {m.label}
              </button>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="label text-steel-400">Referente a</span>
            {meses.opcoes.map((m) => (
              <button
                key={m.valor}
                type="button"
                onClick={() => setReferencia(m.valor)}
                aria-pressed={referencia === m.valor}
                className={`label inline-flex min-h-[40px] items-center rounded-full border px-4 capitalize ${
                  referencia === m.valor ? "border-electric/70 bg-electric/15 text-white" : "border-white/12 text-steel-300"
                }`}
              >
                {m.label}
              </button>
            ))}
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-[180px_minmax(0,1fr)_auto] sm:items-end">
            <label className="block">
              <span className="label text-steel-400">{campo}</span>
              <input
                inputMode="decimal"
                value={valor}
                onChange={(e) => setValor(e.target.value)}
                className="mt-1.5 w-full rounded-xl border border-white/10 bg-surface-2 px-3.5 py-3 text-white outline-none focus:border-electric/60"
              />
            </label>
            <label className="block">
              <span className="label text-steel-400">Observação (opcional)</span>
              <input
                value={obs}
                maxLength={160}
                placeholder={modo === "GUARDAR" ? "Ex.: sobra de novembro" : "Ex.: acerto de novembro, Pix"}
                onChange={(e) => setObs(e.target.value)}
                className="mt-1.5 w-full rounded-xl border border-white/10 bg-surface-2 px-3.5 py-3 text-white outline-none placeholder:text-steel-400/60 focus:border-electric/60"
              />
            </label>
            <button
              type="button"
              onClick={confirmar}
              disabled={pending || bloqueado}
              className="btn-royal label inline-flex min-h-[48px] items-center justify-center gap-2 rounded-full px-5 text-white disabled:opacity-50"
            >
              {pending && <Loader2 className="h-4 w-4 animate-spin" />}
              {modo === "GUARDAR" ? "Guardar" : "Registrar pagamento"}
            </button>
          </div>
          {texto && <p className="mt-2 text-xs text-steel-300">{texto}</p>}
        </div>
      )}
      {msg && <Feedback msg={msg} />}
    </li>
  );
}

function Historico({ h }: { h: PagamentoFeito }) {
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<Msg | null>(null);
  function desfazer() {
    if (!confirm(`Desfazer este lançamento de ${formatBRL(h.valorCents)} de ${h.nome}?`)) return;
    start(async () => setMsg(notify(await desfazerPagamentoBarbeiro(h.id), "Lançamento desfeito.")));
  }
  return (
    <li className="py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 flex-1 text-sm text-white">
          {h.nome} ·{" "}
          {h.tipo === "GUARDAR" ? (
            <span className="text-pink-200">guardou no cofrinho </span>
          ) : h.tipo === "RETIRAR" ? (
            <span className="text-pink-200">pago do cofrinho </span>
          ) : (
            <span className="text-emerald-200">pago </span>
          )}
          <span className="font-semibold">{formatBRL(h.valorCents)}</span>
          <span className="block text-xs text-steel-400">
            {h.quando}
            {h.referencia ? ` · ref. ${h.referencia}` : ""}
            {h.obs ? ` · ${h.obs}` : ""}
          </span>
        </span>
        <button
          type="button"
          onClick={desfazer}
          disabled={pending}
          className="label inline-flex min-h-[40px] items-center gap-1.5 rounded-full border border-white/12 px-3 text-steel-300 hover:border-red-400/50 hover:text-red-200 disabled:opacity-50"
        >
          {pending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Undo2 className="h-3 w-3" />}
          Desfazer
        </button>
      </div>
      {msg && <Feedback msg={msg} />}
    </li>
  );
}
