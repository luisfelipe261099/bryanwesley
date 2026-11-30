"use client";

// Pedido do Bryan: no fim do mês ele paga a comissão dos barbeiros e quer
// registrar aqui, para o saldo de cada um zerar.

import { useState, useTransition } from "react";
import Link from "next/link";
import { FileText, Loader2, Undo2, Wallet } from "lucide-react";
import { Feedback, notify, type Msg } from "@/components/admin/Feedback";
import { formatBRL, parseMoneyToCents } from "@/lib/money";
import { desfazerPagamentoBarbeiro, registrarPagamentoBarbeiro } from "../actions";

export type SaldoBarbeiro = {
  barberId: number;
  nome: string;
  ganhoCents: number;
  pagoCents: number;
  saldoCents: number;
};

export type PagamentoFeito = {
  id: number;
  nome: string;
  valorCents: number;
  quando: string;
  obs: string | null;
};

const centsParaCampo = (c: number) => (Math.max(0, c) / 100).toFixed(2).replace(".", ",");

export function PagamentoBarbeiros({
  saldos,
  historico,
}: {
  saldos: SaldoBarbeiro[];
  historico: PagamentoFeito[];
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
              <Linha key={s.barberId} s={s} />
            ))}
          </ul>
        </>
      )}
      {historico.length > 0 && (
        <div className="border-t border-white/8 pt-4">
          <p className="label text-steel-400">Últimos pagamentos</p>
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

function Linha({ s }: { s: SaldoBarbeiro }) {
  const [aberto, setAberto] = useState(false);
  const [valor, setValor] = useState(centsParaCampo(s.saldoCents));
  const [obs, setObs] = useState("");
  const [msg, setMsg] = useState<Msg | null>(null);
  const [pending, start] = useTransition();
  const cents = parseMoneyToCents(valor);
  const sobra = s.saldoCents - cents;

  function abrir() {
    setValor(centsParaCampo(s.saldoCents));
    setObs("");
    setMsg(null);
    setAberto(true);
  }

  function pagar() {
    if (cents <= 0) return;
    if (!confirm(`Registrar o pagamento de ${formatBRL(cents)} para ${s.nome}?`)) return;
    setMsg(null);
    start(async () => {
      const r = await registrarPagamentoBarbeiro({ barberId: s.barberId, valorCents: cents, obs });
      setMsg(notify(r, "Pagamento registrado."));
      if (r.ok) setAberto(false);
    });
  }

  return (
    <li className="rounded-2xl border border-white/8 bg-white/[0.02] p-3.5" data-ocupado={aberto ? "" : undefined}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-[50%]">
          <p className="font-medium text-white">{s.nome}</p>
          <p className="mt-0.5 text-xs text-steel-400">
            Comissões {formatBRL(s.ganhoCents)} · já pago {formatBRL(s.pagoCents)}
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
          {aberto ? "Fechar" : "Pagar"}
        </button>
      </div>
      {aberto && (
        <div className="mt-3 grid gap-3 border-t border-white/10 pt-3 sm:grid-cols-[160px_minmax(0,1fr)_auto] sm:items-end">
          <label className="block">
            <span className="label text-steel-400">Valor pago (R$)</span>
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
              placeholder="Ex.: acerto de novembro, Pix"
              onChange={(e) => setObs(e.target.value)}
              className="mt-1.5 w-full rounded-xl border border-white/10 bg-surface-2 px-3.5 py-3 text-white outline-none placeholder:text-steel-400/60 focus:border-electric/60"
            />
          </label>
          <button
            type="button"
            onClick={pagar}
            disabled={pending || cents <= 0}
            className="btn-royal label inline-flex min-h-[48px] items-center justify-center gap-2 rounded-full px-5 text-white disabled:opacity-50"
          >
            {pending && <Loader2 className="h-4 w-4 animate-spin" />}
            Registrar pagamento
          </button>
          {cents > 0 && (
            <p className="text-xs text-steel-300 sm:col-span-3">
              {sobra === 0
                ? "O saldo fica zerado."
                : sobra > 0
                  ? `Ainda fica ${formatBRL(sobra)} a receber.`
                  : `Paga ${formatBRL(-sobra)} a mais: fica como adiantamento e desconta do próximo.`}
            </p>
          )}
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
    if (!confirm(`Desfazer o pagamento de ${formatBRL(h.valorCents)} para ${h.nome}? O valor volta para o saldo dele.`)) return;
    start(async () => setMsg(notify(await desfazerPagamentoBarbeiro(h.id), "Pagamento desfeito.")));
  }
  return (
    <li className="py-2.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 flex-1 text-sm text-white">
          {h.nome} · <span className="font-semibold">{formatBRL(h.valorCents)}</span>
          <span className="block text-xs text-steel-400">
            {h.quando}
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
