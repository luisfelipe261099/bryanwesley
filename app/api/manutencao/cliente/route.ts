import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { appointmentCommissions, appointmentServices, appointments } from "@/db/schema";
import { recordCommission } from "@/lib/commissions";

export const dynamic = "force-dynamic";

// Raio-x de um cliente para conferência (manutenção, só leitura).
function autorizado(req: Request) {
  const esperado = process.env.MANUTENCAO_TOKEN;
  const recebido = req.headers.get("x-manutencao-token");
  if (!esperado || !recebido) return false;
  const a = Buffer.from(recebido);
  const b = Buffer.from(esperado);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function linhas(q: ReturnType<typeof sql>) {
  const [rows] = (await db.execute(q)) as unknown as [Record<string, unknown>[]];
  return rows;
}

export async function GET(req: Request) {
  if (!autorizado(req)) return NextResponse.json({ error: "não encontrado" }, { status: 404 });
  const url = new URL(req.url);
  // ?valor=375,1500: atendimentos e pagamentos recentes com esses valores (centavos).
  const valores = (url.searchParams.get("valor") ?? "").split(",").map(Number).filter((v) => v > 0);
  if (valores.length) {
    const vs = sql.join(valores.map((v) => sql`${v}`), sql`, `);
    const [atend, itens, pags, coms] = await Promise.all([
      linhas(sql`select a.id, a.code, a.client_name, a.kind, a.status, a.total_cents, date_format(a.starts_at - interval 3 hour, '%d/%m %H:%i') quando, date_format(a.created_at - interval 3 hour, '%d/%m %H:%i') criado from appointments a where a.total_cents in (${vs}) and a.starts_at > now() - interval 25 day`),
      linhas(sql`select s.appointment_id, a.client_name, a.code, s.name, s.price_cents, a.total_cents, a.kind, date_format(a.starts_at - interval 3 hour, '%d/%m %H:%i') quando from appointment_services s join appointments a on a.id = s.appointment_id where s.price_cents in (${vs}) and a.starts_at > now() - interval 25 day`),
      linhas(sql`select p.id, p.appointment_id, p.user_id, p.kind, p.status, p.amount_cents, p.provider, p.slug, p.description, date_format(p.created_at - interval 3 hour, '%d/%m %H:%i') criado from payments p where p.amount_cents in (${vs}) and p.created_at > now() - interval 25 day`),
      linhas(sql`select c.appointment_id, c.base_cents, c.barber_pct, c.barber_cents, c.from_subscription from appointment_commissions c join appointments a on a.id = c.appointment_id where (c.base_cents in (${vs}) or c.barber_cents in (${vs})) and a.starts_at > now() - interval 25 day`),
    ]);
    return NextResponse.json({ atend, itens, pags, coms });
  }
  const nome = (url.searchParams.get("nome") ?? "").trim();
  if (nome.length < 3) return NextResponse.json({ error: "nome" }, { status: 400 });
  const gente = await linhas(sql`select id, name, phone, role, extra_visits, created_at from users where name like ${"%" + nome + "%"} limit 5`);
  const ids = gente.map((g) => Number(g.id));
  if (!ids.length) return NextResponse.json({ gente });
  const lista = sql.join(ids.map((i) => sql`${i}`), sql`, `);
  const fones = sql.join(gente.map((g) => sql`${String(g.phone)}`), sql`, `);
  const [config, assinaturas, cobre, atendimentos, itens, pagamentos] = await Promise.all([
    linhas(sql`select member_extra_discount_pct, member_night_from from settings where id = 1`),
    linhas(sql`select s.id, s.user_id, s.status, s.plan_id, p.name plano, p.monthly_limit, s.started_at, s.renews_at, s.canceled_at from subscriptions s join plans p on p.id = s.plan_id where s.user_id in (${lista}) order by s.id`),
    linhas(sql`select ps.plan_id, ps.service_id, sv.name, sv.price_cents, ps.monthly_quota from plan_services ps join services sv on sv.id = ps.service_id where ps.plan_id in (select plan_id from subscriptions where user_id in (${lista}))`),
    linhas(sql`select a.id, a.code, a.client_user_id, a.client_phone, a.kind, a.status, a.total_cents, a.extra_credit, a.recurring_slot_id, a.payment_method,
      date_format(a.starts_at - interval 3 hour, '%d/%m %H:%i') quando, date_format(a.created_at - interval 3 hour, '%d/%m %H:%i') criado, a.notes
      from appointments a where (a.client_user_id in (${lista}) or a.client_phone in (${fones})) and a.starts_at > now() - interval 50 day order by a.starts_at`),
    linhas(sql`select s.appointment_id, s.service_id, s.name, s.price_cents from appointment_services s join appointments a on a.id = s.appointment_id
      where (a.client_user_id in (${lista}) or a.client_phone in (${fones})) and a.starts_at > now() - interval 50 day`),
    linhas(sql`select p.id, p.appointment_id, p.kind, p.status, p.amount_cents, p.provider, p.slug, p.description, date_format(p.created_at - interval 3 hour, '%d/%m %H:%i') criado
      from payments p where p.user_id in (${lista}) and p.created_at > now() - interval 50 day order by p.id`),
  ]);
  return NextResponse.json({ config, gente, assinaturas, cobre, atendimentos, itens, pagamentos });
}

/**
 * { acao: "acertar-preco", code, precoCents }: corrige o valor de um
 * atendimento de um serviço só (ex.: desconto aplicado em dobro) e, se ele
 * já foi finalizado, refaz a comissão com o valor certo.
 */
export async function POST(req: Request) {
  if (!autorizado(req)) return NextResponse.json({ error: "não encontrado" }, { status: 404 });
  const body = (await req.json().catch(() => ({}))) as { acao?: string; code?: string; precoCents?: number };
  if (body.acao !== "acertar-preco" || !body.code || !Number.isInteger(body.precoCents) || body.precoCents! <= 0) {
    return NextResponse.json({ error: "pedido inválido" }, { status: 400 });
  }
  const appt = await db.query.appointments.findFirst({ where: eq(appointments.code, body.code) });
  if (!appt) return NextResponse.json({ error: "atendimento não encontrado" }, { status: 404 });
  const itens = await db.select().from(appointmentServices).where(eq(appointmentServices.appointmentId, appt.id));
  const comServico = itens.filter((i) => i.serviceId !== null);
  if (comServico.length !== 1 || itens.length !== 1) {
    return NextResponse.json({ error: "só para atendimento de um serviço, sem ajustes" }, { status: 400 });
  }
  const antes = { total: appt.totalCents, item: comServico[0].priceCents };
  await db.update(appointmentServices).set({ priceCents: body.precoCents! }).where(eq(appointmentServices.id, comServico[0].id));
  await db.update(appointments).set({ totalCents: body.precoCents! }).where(and(eq(appointments.id, appt.id)));
  let comissao = null;
  if (appt.status === "CONCLUIDO") {
    await db.delete(appointmentCommissions).where(eq(appointmentCommissions.appointmentId, appt.id));
    comissao = await recordCommission(appt.id);
  }
  return NextResponse.json({ ok: true, code: appt.code, antes, depois: body.precoCents, comissao });
}
