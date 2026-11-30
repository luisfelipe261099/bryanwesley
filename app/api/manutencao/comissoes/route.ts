import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/db/client";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Conferência das comissões contra a agenda (manutenção, só leitura).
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
  // Mês da loja (Curitiba, UTC-3).
  const mes = sql`date_format(a.starts_at - interval 3 hour, '%Y-%m')`;
  const [config, faixas, equipe, porMes, semComissao, foraDeConcluido, outroBarbeiro, baseDiferente, pctPorMes, pagamentos] =
    await Promise.all([
      linhas(sql`select default_barber_pct, subscription_commission_base from settings where id = 1`),
      linhas(sql`select barber_id, min_revenue_cents, barber_pct, label from commission_tiers`),
      linhas(sql`select b.id, b.short_name, b.commission_pct, b.active from barbers b order by b.sort_order`),
      linhas(sql`select ${mes} mes, c.barber_id, count(*) n, sum(c.base_cents) base, sum(c.barber_cents) barbeiro, sum(c.shop_cents) casa,
        sum(c.from_subscription) do_plano, min(a.starts_at) primeiro, max(a.starts_at) ultimo
        from appointment_commissions c join appointments a on a.id = c.appointment_id group by 1, 2 order by 1, 2`),
      linhas(sql`select ${mes} mes, a.barber_id, count(*) n, sum(a.total_cents) total from appointments a
        left join appointment_commissions c on c.appointment_id = a.id
        where a.status = 'CONCLUIDO' and c.id is null group by 1, 2`),
      linhas(sql`select a.id, a.code, a.status, ${mes} mes, c.barber_cents from appointment_commissions c
        join appointments a on a.id = c.appointment_id where a.status <> 'CONCLUIDO'`),
      linhas(sql`select a.id, a.code, a.barber_id appt_barber, c.barber_id com_barber, ${mes} mes from appointment_commissions c
        join appointments a on a.id = c.appointment_id where a.barber_id <> c.barber_id`),
      // Avulso sem item coberto pelo plano: a base tem que ser o total do atendimento.
      linhas(sql`select a.id, a.code, a.client_name, ${mes} mes, a.barber_id, c.base_cents, a.total_cents, c.barber_pct, c.barber_cents
        from appointment_commissions c join appointments a on a.id = c.appointment_id
        where c.from_subscription = 0
          and not exists (select 1 from appointment_services s where s.appointment_id = a.id and s.price_cents = 0)
          and c.base_cents <> a.total_cents`),
      linhas(sql`select ${mes} mes, c.barber_id, c.barber_pct, count(*) n, sum(c.base_cents) base, sum(c.barber_cents) barbeiro,
        min(a.starts_at) primeiro, max(a.starts_at) ultimo, min(c.created_at) lancado_de, max(c.created_at) lancado_ate from appointment_commissions c
        join appointments a on a.id = c.appointment_id group by 1, 2, 3 order by 1, 2, 3`),
      linhas(sql`select count(*) n from barber_payouts`),
    ]);
  // Já passou do horário e ninguém finalizou: sem comissão lançada.
  const naoFinalizados = await linhas(sql`select a.id, a.code, a.client_name, a.barber_id, a.status, a.kind, a.total_cents,
      date_format(a.starts_at - interval 3 hour, '%d/%m %H:%i') quando from appointments a
      where a.status in ('PENDENTE', 'CONFIRMADO', 'EM_ANDAMENTO') and a.ends_at < now() - interval 30 minute
      and a.starts_at > now() - interval 45 day order by a.starts_at`);
  return NextResponse.json({ config, faixas, equipe, porMes, semComissao, foraDeConcluido, outroBarbeiro, baseDiferente, pctPorMes, pagamentos, naoFinalizados });
}
