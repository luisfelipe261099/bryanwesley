// ───────────────────────────────────────────────────────────
// Relatórios de fechamento. Tudo sai da razão de comissões, que é
// gravada atendimento a atendimento — o número bate com a agenda.
// ───────────────────────────────────────────────────────────
import { and, asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { db } from "@/db/client";
import {
  appointmentCommissions,
  appointmentServices,
  appointments,
  barberPayouts,
  barbers,
  users,
} from "@/db/schema";
import { shopTimeToUtc, utcToShopParts, formatShopTime } from "./time";

/** Mês da loja (AAAA-MM) de um instante. */
export function mesDaLoja(d = new Date()) {
  const p = utcToShopParts(d);
  return `${p.year}-${String(p.month).padStart(2, "0")}`;
}

/** Início e fim (exclusivo) de um mês da loja, em instantes UTC. */
export function monthRange(year: number, month: number) {
  const start = shopTimeToUtc(year, month, 1, 0);
  const end =
    month === 12
      ? shopTimeToUtc(year + 1, 1, 1, 0)
      : shopTimeToUtc(year, month + 1, 1, 0);
  return { start, end };
}

export type CommissionLine = {
  id: number;
  data: string;
  hora: string;
  cliente: string;
  servicos: string;
  barbeiro: string;
  barberId: number;
  baseCents: number;
  barberPct: number;
  barberCents: number;
  shopCents: number;
  origem: "Plano" | "Avulso";
};

/** Lançamentos do mês, opcionalmente de um barbeiro só. */
export async function commissionReport(
  year: number,
  month: number,
  barberId?: number | null
): Promise<CommissionLine[]> {
  return linhasDeComissao({ ...monthRange(year, month), barberId });
}

/** Lançamentos de um período (ou de todo o histórico, sem datas). */
async function linhasDeComissao(f: { start?: Date; end?: Date; barberId?: number | null }): Promise<CommissionLine[]> {
  const { start, end, barberId } = f;
  const rows = await db
    .select({
      c: appointmentCommissions,
      a: appointments,
      b: barbers,
      u: users,
    })
    .from(appointmentCommissions)
    .innerJoin(appointments, eq(appointments.id, appointmentCommissions.appointmentId))
    .innerJoin(barbers, eq(barbers.id, appointmentCommissions.barberId))
    .innerJoin(users, eq(users.id, barbers.userId))
    .where(
      and(
        // Mês do atendimento: o fechamento pode ser registrado no dia seguinte.
        start ? gte(appointments.startsAt, start) : undefined,
        end ? lt(appointments.startsAt, end) : undefined,
        barberId ? eq(appointmentCommissions.barberId, barberId) : undefined
      )
    )
    .orderBy(asc(appointments.startsAt));

  // O que foi feito em cada atendimento: sem isso a linha "Base" não tinha
  // como ser conferida com a agenda.
  const ids = rows.map((r) => r.a.id);
  const itens = ids.length
    ? await db
        .select({ appointmentId: appointmentServices.appointmentId, name: appointmentServices.name })
        .from(appointmentServices)
        .where(inArray(appointmentServices.appointmentId, ids))
    : [];
  const servicosDe = new Map<number, string[]>();
  for (const i of itens) {
    servicosDe.set(i.appointmentId, [...(servicosDe.get(i.appointmentId) ?? []), i.name]);
  }

  return rows.map(({ c, a, b, u }) => {
    const p = utcToShopParts(a.startsAt);
    return {
      id: c.id,
      data: `${String(p.day).padStart(2, "0")}/${String(p.month).padStart(2, "0")}/${p.year}`,
      hora: formatShopTime(a.startsAt),
      cliente: a.clientName,
      servicos: (servicosDe.get(a.id) ?? []).join(" + "),
      barbeiro: u.name,
      barberId: b.id,
      baseCents: c.baseCents,
      barberPct: c.barberPct,
      barberCents: c.barberCents,
      shopCents: c.shopCents,
      origem: c.fromSubscription ? "Plano" : "Avulso",
    };
  });
}

export function summarize(lines: CommissionLine[]) {
  return lines.reduce(
    (acc, l) => ({
      atendimentos: acc.atendimentos + 1,
      baseCents: acc.baseCents + l.baseCents,
      barberCents: acc.barberCents + l.barberCents,
      shopCents: acc.shopCents + l.shopCents,
    }),
    { atendimentos: 0, baseCents: 0, barberCents: 0, shopCents: 0 }
  );
}

/** Agrupa por barbeiro, para o fechamento da equipe. */
export function byBarber(lines: CommissionLine[]) {
  const map = new Map<number, { nome: string } & ReturnType<typeof summarize>>();
  for (const l of lines) {
    const cur =
      map.get(l.barberId) ??
      { nome: l.barbeiro, atendimentos: 0, baseCents: 0, barberCents: 0, shopCents: 0 };
    map.set(l.barberId, {
      nome: l.barbeiro,
      atendimentos: cur.atendimentos + 1,
      baseCents: cur.baseCents + l.baseCents,
      barberCents: cur.barberCents + l.barberCents,
      shopCents: cur.shopCents + l.shopCents,
    });
  }
  return Array.from(map.entries()).map(([barberId, v]) => ({ barberId, ...v }));
}

/**
 * CSV com ponto e vírgula e vírgula decimal — abre direto no Excel pt-BR.
 * `cabecalho` garante as colunas mesmo num mês vazio (antes saía um
 * arquivo em branco, que parecia erro).
 */
export function toCsv(rows: Record<string, string | number>[], cabecalho?: string[]) {
  const headers = rows.length ? Object.keys(rows[0]) : cabecalho ?? [];
  if (headers.length === 0) return "";
  const esc = (v: string | number) => {
    let s = String(v);
    // Nome de cliente é texto que o próprio cliente digitou. Começando com
    // = + - @ (ou tab/CR), o Excel lê como fórmula e executa ao abrir o
    // arquivo. A aspa simples na frente neutraliza sem sujar a leitura.
    if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    // CR solto também quebra a linha no Excel: sem aspas, a linha seguinte
    // começava com uma fórmula viva, passando por cima da aspa simples.
    return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const body = rows.map((r) => headers.map((h) => esc(r[h])).join(";"));
  // BOM para o Excel reconhecer o acento.
  return "﻿" + [headers.join(";"), ...body].join("\r\n");
}

export const brl = (cents: number) =>
  (cents / 100).toFixed(2).replace(".", ",");


export type TipoMovimento = "PAGAMENTO" | "GUARDAR" | "RETIRAR";

/**
 * A conta de um barbeiro a partir das comissões e dos movimentos:
 * a receber = comissões − pago direto − guardado no cofrinho;
 * cofrinho = guardado − retirado; recebido = pago direto + retirado.
 */
function contaDoBarbeiro(ganhoCents: number, mov: Partial<Record<TipoMovimento, number>>) {
  const pago = mov.PAGAMENTO ?? 0;
  const guardado = mov.GUARDAR ?? 0;
  const retirado = mov.RETIRAR ?? 0;
  return {
    ganhoCents,
    /** Tudo o que já foi entregue a ele: pago direto + pago do cofrinho. */
    pagoCents: pago + retirado,
    /** Só o pago direto: é o que entra na conta do "a receber". */
    pagoDiretoCents: pago,
    guardadoCents: guardado,
    saldoCents: ganhoCents - pago - guardado,
    cofrinhoCents: guardado - retirado,
  };
}

/**
 * Quanto cada barbeiro tem a receber agora e quanto tem no cofrinho. Não
 * depende do mês: o que ficou de um mês para o outro continua no saldo,
 * e pagar a mais aparece como negativo (adiantamento).
 */
export async function saldosDosBarbeiros() {
  const [comissoes, movimentos, ultimos] = await Promise.all([
    db
      .select({ barberId: appointmentCommissions.barberId, cents: sql<string>`sum(${appointmentCommissions.barberCents})` })
      .from(appointmentCommissions)
      .groupBy(appointmentCommissions.barberId),
    db
      .select({ barberId: barberPayouts.barberId, tipo: barberPayouts.tipo, cents: sql<string>`sum(${barberPayouts.amountCents})` })
      .from(barberPayouts)
      .groupBy(barberPayouts.barberId, barberPayouts.tipo),
    db.select().from(barberPayouts).orderBy(desc(barberPayouts.paidAt), desc(barberPayouts.id)).limit(30),
  ]);
  const ganho = new Map(comissoes.map((c) => [c.barberId, Number(c.cents ?? 0)]));
  const mov = new Map<number, Partial<Record<TipoMovimento, number>>>();
  for (const m of movimentos) mov.set(m.barberId, { ...mov.get(m.barberId), [m.tipo]: Number(m.cents ?? 0) });
  const ids = new Set([...ganho.keys(), ...mov.keys()]);
  return {
    saldos: Array.from(ids).map((barberId) => ({ barberId, ...contaDoBarbeiro(ganho.get(barberId) ?? 0, mov.get(barberId) ?? {}) })),
    historico: ultimos,
  };
}


/**
 * Extrato de um barbeiro: cada atendimento que gerou comissão, os
 * pagamentos já feitos e o saldo. É o que sustenta o "a receber".
 */
export async function extratoDoBarbeiro(barberId: number) {
  const [linhas, pagamentos] = await Promise.all([
    linhasDeComissao({ barberId }),
    db.select().from(barberPayouts).where(eq(barberPayouts.barberId, barberId)).orderBy(asc(barberPayouts.paidAt)),
  ]);
  return { linhas, pagamentos };
}


/** O "a receber" e o cofrinho de um barbeiro, para a tela dele. */
export async function saldoDoBarbeiro(barberId: number) {
  const [[ganho], movimentos, ultimos] = await Promise.all([
    db
      .select({ cents: sql<string>`coalesce(sum(${appointmentCommissions.barberCents}), 0)` })
      .from(appointmentCommissions)
      .where(eq(appointmentCommissions.barberId, barberId)),
    db
      .select({ tipo: barberPayouts.tipo, cents: sql<string>`sum(${barberPayouts.amountCents})` })
      .from(barberPayouts)
      .where(eq(barberPayouts.barberId, barberId))
      .groupBy(barberPayouts.tipo),
    db
      .select()
      .from(barberPayouts)
      .where(eq(barberPayouts.barberId, barberId))
      .orderBy(desc(barberPayouts.paidAt), desc(barberPayouts.id))
      .limit(8),
  ]);
  const mov: Partial<Record<TipoMovimento, number>> = {};
  for (const m of movimentos) mov[m.tipo] = Number(m.cents ?? 0);
  return { ...contaDoBarbeiro(Number(ganho?.cents ?? 0), mov), ultimos };
}


/**
 * A tela do barbeiro mostra só o mês corrente (pedido do Bryan: virou o
 * mês, zera, para não misturar). Conta o que foi lançado com referência
 * a este mês; o cofrinho é guardado e atravessa os meses.
 */
export async function acertoDoMesDoBarbeiro(barberId: number, mes = mesDaLoja()) {
  const [doMes, conta] = await Promise.all([
    db
      .select()
      .from(barberPayouts)
      .where(and(eq(barberPayouts.barberId, barberId), eq(barberPayouts.referencia, mes)))
      .orderBy(desc(barberPayouts.paidAt), desc(barberPayouts.id)),
    saldoDoBarbeiro(barberId),
  ]);
  const somar = (t: TipoMovimento) => doMes.filter((m) => m.tipo === t).reduce((x, m) => x + m.amountCents, 0);
  return {
    mes,
    pagoDiretoCents: somar("PAGAMENTO"),
    guardadoCents: somar("GUARDAR"),
    lancamentos: doMes,
    cofrinhoCents: conta.cofrinhoCents,
  };
}
