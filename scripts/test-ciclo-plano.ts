// Atendimentos do plano contam pelo período pago (do vencimento ao próximo),
// não pelo mês do calendário. Pedido do Bryan.
import "../db/load-env";
import { db, pool } from "../db/client";
import { appointments, appointmentServices, plans, planServices, services, settings, subscriptions, users } from "../db/schema";
import { eq, like } from "drizzle-orm";
import { cicloPorAncora, createBooking } from "../lib/appointments";
import { getActiveBarbers, getSettings } from "../lib/schedule";
import { shopToday, addDays, weekdayOf, shopTimeToUtc } from "../lib/time";

let p = 0, f = 0;
const ok = (l: string, c: boolean, e = "") => (c ? (p++, console.log("  ✓ " + l)) : (f++, console.log("  ✗ " + l + " " + e)));

async function limpar() {
  for (const g of await db.select().from(users).where(like(users.phone, "4197099%"))) {
    for (const a of await db.select().from(appointments).where(eq(appointments.clientUserId, g.id))) {
      await db.delete(appointmentServices).where(eq(appointmentServices.appointmentId, a.id)); await db.delete(appointments).where(eq(appointments.id, a.id));
    }
    await db.delete(subscriptions).where(eq(subscriptions.userId, g.id)); await db.delete(users).where(eq(users.id, g.id));
  }
  await db.delete(planServices).where(eq(planServices.planId, 9902)); await db.delete(plans).where(eq(plans.id, 9902));
}

async function main() {
  console.log("\n1. Cálculo do período");
  const c1 = cicloPorAncora("2027-01-11", "2026-12-22");
  ok("pago dia 11: 22/12 está no período 11/12 a 11/01", c1.inicioKey === "2026-12-11" && c1.fimKey === "2027-01-11", JSON.stringify(c1));
  const c2 = cicloPorAncora("2027-01-11", "2027-01-11");
  ok("o próprio dia 11/01 já é o período novo (11/01 a 11/02)", c2.inicioKey === "2027-01-11" && c2.fimKey === "2027-02-11");
  const c3 = cicloPorAncora("2027-01-11", "2027-01-10");
  ok("10/01 ainda é o período velho", c3.inicioKey === "2026-12-11" && c3.fimKey === "2027-01-11");
  const c4 = cicloPorAncora("2027-01-31", "2027-02-15");
  ok("vencimento dia 31 em fevereiro vira dia 28 (31/01 a 28/02)", c4.inicioKey === "2027-01-31" && c4.fimKey === "2027-02-28", JSON.stringify(c4));
  const c5 = cicloPorAncora("2027-01-01", "2026-12-31");
  ok("pago dia 1º: igual ao mês do calendário", c5.inicioKey === "2026-12-01" && c5.fimKey === "2027-01-01");

  console.log("\n2. Na agenda");
  await limpar();
  const antes = await getSettings();
  await db.update(settings).set({ closedWeekdays: [], memberNightFrom: null, memberExtraDiscountPct: 0, maxAdvanceDays: 90 }).where(eq(settings.id, 1));
  const [b] = await getActiveBarbers();
  const svc = (await db.select().from(services)).find((s) => s.active && s.priceCents > 0 && s.durationMin <= 45)!;
  await db.insert(plans).values({ id: 9902, slug: "teste-ciclo", name: "Plano teste ciclo", priceCents: 10000, annualPriceCents: 10000, features: [], monthlyLimit: 4 });
  await db.insert(planServices).values({ planId: 9902, serviceId: svc.id });
  await db.insert(users).values({ name: "Mensalista Ciclo", phone: "41970990001", role: "CLIENT" });
  const [u] = await db.select().from(users).where(eq(users.phone, "41970990001"));
  // Vence daqui a 10 dias: o período atual termina nesse dia.
  const venc = addDays(shopToday(), 10);
  const [vy, vm, vd] = venc.split("-").map(Number);
  await db.insert(subscriptions).values({ userId: u.id, planId: 9902, cycle: "MENSAL", status: "ATIVA", renewsAt: shopTimeToUtc(vy, vm, vd, 20 * 60) });
  const tentar = (dia: string, hora: string) => createBooking({ serviceIds: [svc.id], dateKey: dia, time: hora, barberId: b.id, clientName: u.name, clientPhone: u.phone, userId: u.id, skipConfirmation: true });
  // Primeiro horário livre a partir de `hora` (a demo pode ter o horário ocupado).
  const marcar = async (dia: string, hora: string) => {
    let [h] = hora.split(":").map(Number);
    for (; h < 20; h++) {
      try { return await tentar(dia, `${String(h).padStart(2, "0")}:00`); } catch (e) { if (!/preenchido|reservado|livre/i.test(String(e))) throw e; }
    }
    throw new Error("sem horário livre em " + dia);
  };
  const d1 = addDays(shopToday(), 1);
  for (const h of ["09:00", "11:00", "13:00", "15:00"]) await marcar(d1, h);
  const quinto = await marcar(addDays(venc, -1), "10:00");
  ok("5º no mesmo período (véspera do vencimento) sai avulso", quinto.kind === "AVULSO" && quinto.totalCents > 0, `${quinto.kind} ${quinto.totalCents}`);
  const novo = await marcar(venc, "10:00");
  ok("no dia do vencimento começa o período novo: sai pelo plano", novo.kind === "ASSINANTE" && novo.totalCents === 0, `${novo.kind} ${novo.totalCents}`);

  await db.update(settings).set({ closedWeekdays: antes.closedWeekdays, memberNightFrom: antes.memberNightFrom, memberExtraDiscountPct: antes.memberExtraDiscountPct, maxAdvanceDays: antes.maxAdvanceDays }).where(eq(settings.id, 1));
  await limpar();
  console.log(`\n${p} ok, ${f} falhas`);
  await pool.end(); process.exit(f ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
