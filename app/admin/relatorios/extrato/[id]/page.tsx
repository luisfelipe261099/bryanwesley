import Link from "next/link";
import { notFound } from "next/navigation";
import { ChevronLeft } from "lucide-react";
import { requireRole } from "@/lib/auth";
import { getBarberWithUser } from "@/lib/queries";
import { extratoDoBarbeiro, type CommissionLine } from "@/lib/reports";
import { formatBRL } from "@/lib/money";
import { utcToShopParts } from "@/lib/time";
import { Imprimir } from "./Imprimir";

export const dynamic = "force-dynamic";

// Pedido do Bryan: no fechamento, cada valor discriminado — atendimento
// por atendimento, o que é avulso e o que é plano, o percentual e o que
// já foi pago. A folha é clara para imprimir ou mandar ao barbeiro.

const MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

function soma(ls: CommissionLine[]) {
  return ls.reduce(
    (t, l) => ({ n: t.n + 1, base: t.base + l.baseCents, comissao: t.comissao + l.barberCents }),
    { n: 0, base: 0, comissao: 0 }
  );
}

function dataHora(d: Date) {
  const p = utcToShopParts(d);
  const h = `${String(Math.floor(p.minutesOfDay / 60)).padStart(2, "0")}:${String(p.minutesOfDay % 60).padStart(2, "0")}`;
  return `${String(p.day).padStart(2, "0")}/${String(p.month).padStart(2, "0")}/${p.year} ${h}`;
}

export default async function ExtratoBarbeiro({ params }: { params: { id: string } }) {
  await requireRole(["ADMIN"]);
  const id = Number(params.id);
  if (!Number.isInteger(id) || id <= 0) notFound();
  const barbeiro = await getBarberWithUser(id);
  if (!barbeiro || barbeiro.id !== id) notFound();
  const { linhas, pagamentos } = await extratoDoBarbeiro(id);

  const total = soma(linhas);
  const somaTipo = (t: string) => pagamentos.filter((p) => p.tipo === t).reduce((x, p) => x + p.amountCents, 0);
  const pagoDireto = somaTipo("PAGAMENTO");
  const guardado = somaTipo("GUARDAR");
  const retirado = somaTipo("RETIRAR");
  const pago = pagoDireto + guardado;
  const saldo = total.comissao - pago;
  const cofrinho = guardado - retirado;
  const avulso = soma(linhas.filter((l) => l.origem === "Avulso"));
  const plano = soma(linhas.filter((l) => l.origem === "Plano"));
  const porPct = Array.from(new Set(linhas.map((l) => l.barberPct)))
    .sort((a, b) => a - b)
    .map((pct) => ({ pct, ...soma(linhas.filter((l) => l.barberPct === pct)) }));

  // Mês → dia → atendimentos, na ordem da agenda.
  const meses = new Map<string, Map<string, CommissionLine[]>>();
  for (const l of linhas) {
    const [, mm, aaaa] = l.data.split("/");
    const chave = `${aaaa}-${mm}`;
    const dias = meses.get(chave) ?? new Map<string, CommissionLine[]>();
    dias.set(l.data, [...(dias.get(l.data) ?? []), l]);
    meses.set(chave, dias);
  }
  const emitido = dataHora(new Date());

  const th = "border-b border-slate-300 px-2 py-1.5 text-left text-[11px] font-semibold uppercase tracking-wide text-slate-500";
  const td = "border-b border-slate-200 px-2 py-1.5 align-top";
  const num = "text-right tabular-nums whitespace-nowrap";

  return (
    <div className="space-y-4 print:space-y-0">
      <div className="flex print:hidden flex-wrap items-center justify-between gap-3">
        <Link href="/admin/relatorios" className="label inline-flex items-center gap-1 text-steel-300 hover:text-white">
          <ChevronLeft className="h-4 w-4" /> Relatórios
        </Link>
        <Imprimir />
      </div>

      <article className="folha mx-auto max-w-4xl rounded-2xl bg-white p-5 text-[13px] text-slate-800 sm:p-8">
        <header className="flex flex-wrap items-end justify-between gap-2 border-b-2 border-slate-800 pb-3">
          <div>
            <p className="text-xs font-semibold uppercase tracking-widest text-slate-500">Bryan Wesley Barbearia · Extrato de comissão</p>
            <h1 className="mt-1 text-2xl font-bold text-slate-900">{barbeiro.user.name}</h1>
          </div>
          <p className="text-xs text-slate-500">Emitido em {emitido}</p>
        </header>

        {/* Resumo */}
        <table className="mt-4 w-full border-collapse">
          <tbody>
            {[
              ["Atendimentos", String(total.n)],
              ["Valor gerado (base da comissão)", formatBRL(total.base)],
              ["Comissão total", formatBRL(total.comissao)],
              ["Já pago", `− ${formatBRL(pagoDireto)}`],
              ["Guardado no cofrinho", `− ${formatBRL(guardado)}`],
            ].map(([k, v]) => (
              <tr key={k}>
                <td className={td}>{k}</td>
                <td className={`${td} ${num} font-medium`}>{v}</td>
              </tr>
            ))}
            <tr>
              <td className="px-2 py-2 text-base font-bold text-slate-900">
                {saldo >= 0 ? "A receber" : "Pago adiantado"}
              </td>
              <td className={`px-2 py-2 text-lg font-bold text-slate-900 ${num}`}>{formatBRL(Math.abs(saldo))}</td>
            </tr>
          </tbody>
        </table>

        <table className="mt-2 w-full border-collapse">
          <tbody>
            <tr>
              <td className={td}>Cofrinho (guardado − pago do cofrinho)</td>
              <td className={`${td} ${num} font-medium`}>
                {formatBRL(guardado)} − {formatBRL(retirado)} = <b>{formatBRL(cofrinho)}</b>
              </td>
            </tr>
          </tbody>
        </table>

        {/* Composição */}
        <h2 className="mt-6 text-sm font-bold uppercase tracking-wide text-slate-900">Composição</h2>
        <div className="overflow-x-auto">
        <table className="mt-2 w-full border-collapse">
          <thead>
            <tr>
              <th className={th}></th>
              <th className={`${th} text-right`}>Atend.</th>
              <th className={`${th} text-right`}>Base</th>
              <th className={`${th} text-right`}>Comissão</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td className={td}>Avulso</td>
              <td className={`${td} ${num}`}>{avulso.n}</td>
              <td className={`${td} ${num}`}>{formatBRL(avulso.base)}</td>
              <td className={`${td} ${num}`}>{formatBRL(avulso.comissao)}</td>
            </tr>
            <tr>
              <td className={td}>Plano (rateio)</td>
              <td className={`${td} ${num}`}>{plano.n}</td>
              <td className={`${td} ${num}`}>{formatBRL(plano.base)}</td>
              <td className={`${td} ${num}`}>{formatBRL(plano.comissao)}</td>
            </tr>
            {porPct.map((p) => (
              <tr key={p.pct} className="text-slate-500">
                <td className={td}>A {p.pct}%</td>
                <td className={`${td} ${num}`}>{p.n}</td>
                <td className={`${td} ${num}`}>{formatBRL(p.base)}</td>
                <td className={`${td} ${num}`}>{formatBRL(p.comissao)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>

        {/* Atendimento por atendimento */}
        <h2 className="mt-6 text-sm font-bold uppercase tracking-wide text-slate-900">Atendimentos</h2>
        {linhas.length === 0 ? (
          <p className="mt-2 text-slate-500">Nenhum atendimento finalizado.</p>
        ) : (
          Array.from(meses.entries()).map(([chave, dias]) => {
            const [aaaa, mm] = chave.split("-");
            const doMes = soma(Array.from(dias.values()).flat());
            return (
              <section key={chave} className="mt-3">
                <p className="bg-slate-100 px-2 py-1.5 text-xs font-bold uppercase tracking-wide text-slate-700">
                  {MESES[Number(mm) - 1]} de {aaaa} · {doMes.n} atendimento(s) · comissão {formatBRL(doMes.comissao)}
                </p>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[620px] border-collapse">
                    <thead>
                      <tr>
                        <th className={th}>Hora</th>
                        <th className={th}>Cliente e serviço</th>
                        <th className={th}>Origem</th>
                        <th className={`${th} text-right`}>Base</th>
                        <th className={`${th} text-right`}>%</th>
                        <th className={`${th} text-right`}>Comissão</th>
                      </tr>
                    </thead>
                    {Array.from(dias.entries()).map(([dia, ls]) => {
                      const s = soma(ls);
                      return (
                        <tbody key={dia} className="break-inside-avoid">
                          <tr>
                            <td colSpan={6} className="border-b border-slate-300 px-2 pb-1 pt-3 text-xs font-bold text-slate-700">
                              {dia}
                            </td>
                          </tr>
                          {ls.map((l) => (
                            <tr key={l.id}>
                              <td className={`${td} whitespace-nowrap text-slate-500`}>{l.hora}</td>
                              <td className={td}>
                                {l.cliente}
                                {l.servicos && <span className="block text-[11px] text-slate-500">{l.servicos}</span>}
                              </td>
                              <td className={td}>{l.origem}</td>
                              <td className={`${td} ${num}`}>{formatBRL(l.baseCents)}</td>
                              <td className={`${td} ${num} text-slate-500`}>{l.barberPct}%</td>
                              <td className={`${td} ${num} font-medium`}>{formatBRL(l.barberCents)}</td>
                            </tr>
                          ))}
                          <tr className="text-slate-600">
                            <td colSpan={3} className="px-2 py-1.5 text-right text-xs">Total do dia · {s.n} atend.</td>
                            <td className={`px-2 py-1.5 text-xs ${num}`}>{formatBRL(s.base)}</td>
                            <td></td>
                            <td className={`px-2 py-1.5 text-xs font-semibold ${num}`}>{formatBRL(s.comissao)}</td>
                          </tr>
                        </tbody>
                      );
                    })}
                  </table>
                </div>
              </section>
            );
          })
        )}

        {/* Pagamentos */}
        <h2 className="mt-6 text-sm font-bold uppercase tracking-wide text-slate-900">Pagamentos e cofrinho</h2>
        {pagamentos.length === 0 ? (
          <p className="mt-2 text-slate-500">Nenhum pagamento registrado ainda.</p>
        ) : (
          <table className="mt-2 w-full border-collapse">
            <tbody>
              {pagamentos.map((p) => (
                <tr key={p.id}>
                  <td className={`${td} whitespace-nowrap`}>{dataHora(p.paidAt)}</td>
                  <td className={td}>
                    {p.tipo === "GUARDAR" ? "Guardado no cofrinho" : p.tipo === "RETIRAR" ? "Pago do cofrinho" : "Pago"}
                    {p.note && <span className="block text-[11px] text-slate-500">{p.note}</span>}
                  </td>
                  <td className={`${td} ${num}`}>{formatBRL(p.amountCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <div className="mt-6 flex justify-between border-t-2 border-slate-800 pt-3 text-base font-bold text-slate-900">
          <span>
            Comissão {formatBRL(total.comissao)} − pago {formatBRL(pagoDireto)}
            {guardado > 0 && <> − guardado {formatBRL(guardado)}</>}
          </span>
          <span>
            {saldo >= 0 ? "A receber" : "Adiantado"} {formatBRL(Math.abs(saldo))}
          </span>
        </div>
      </article>
    </div>
  );
}
