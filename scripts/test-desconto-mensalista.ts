// Desconto de mensalista: a cota do serviço acabou (5º Combo do mês) e a
// remarcação de um avulso com desconto mantém o preço combinado.
import "../db/load-env";
import { db, pool } from "../db/client";
import { appointments, appointmentServices, plans, planServices, services, settings, subscriptions, users } from "../db/schema";
import { eq, like } from "drizzle-orm";
import { createBooking, rescheduleBooking } from "../lib/appointments";
import { getActiveBarbers, getSettings } from "../lib/schedule";
import { shopToday, addDays, weekdayOf } from "../lib/time";

let p = 0, f = 0;
const ok = (l: string, c: boolean, e = "") => (c ? (p++, console.log("  ✓ " + l)) : (f++, console.log("  ✗ " + l + " " + e)));

async function limpar() {
  const gente = await db.select().from(users).where(like(users.phone, "4197077%"));
  for (const g of gente) {
    const aps = await db.select().from(appointments).where(eq(appointments.clientUserId, g.id));
    for (const a of aps) { await db.delete(appointmentServices).where(eq(appointmentServices.appointmentId, a.id)); await db.delete(appointments).where(eq(appointments.id, a.id)); }
    await db.delete(subscriptions).where(eq(subscriptions.userId, g.id)); await db.delete(users).where(eq(users.id, g.id));
  }
  await db.delete(planServices).where(eq(planServices.planId, 9901)); await db.delete(plans).where(eq(plans.id, 9901));
}

async function main() {
  await limpar();
  await db.update(settings).set({ memberExtraDiscountPct: 75, memberNightFrom: null }).where(eq(settings.id, 1));
  const st = await getSettings();
  const [b] = await getActiveBarbers();
  const combo = (await db.select().from(services)).find((s) => s.active && s.priceCents > 0)!;
  // Plano como o do Júnior: 4 atendimentos no mês e cota de 4 no serviço.
  await db.insert(plans).values({ id: 9901, slug: "teste-cota", name: "Plano teste cota", priceCents: 16990, annualPriceCents: 16990, features: [], monthlyLimit: 4 });
  await db.insert(planServices).values({ planId: 9901, serviceId: combo.id, monthlyQuota: 4 });
  await db.insert(users).values({ name: "Mensalista Cota", phone: "41970770001", role: "CLIENT" });
  const [u] = await db.select().from(users).where(eq(users.phone, "41970770001"));
  await db.insert(subscriptions).values({ userId: u.id, planId: 9901, cycle: "MENSAL", status: "ATIVA", renewsAt: new Date(Date.now() + 40 * 86400_000) });

  // 5 dias abertos à frente, no mesmo mês.
  const dias: string[] = [];
  for (let d = addDays(shopToday(), 1); dias.length < 6; d = addDays(d, 1)) if (!st.closedWeekdays.includes(weekdayOf(d))) dias.push(d);
  const mesmoMes = dias.filter((d) => d.slice(0, 7) === dias[0].slice(0, 7));
  if (mesmoMes.length < 6) console.log("  (aviso: poucos dias no mesmo mês; usando os que há)");
  const marcar = (dia: string, hora = "10:00") => createBooking({ serviceIds: [combo.id], dateKey: dia, time: hora, barberId: b.id, clientName: u.name, clientPhone: u.phone, userId: u.id, skipConfirmation: true });

  console.log("\n1. Cota do serviço");
  for (let i = 0; i < 4; i++) await marcar(dias[0], `${String(9 + i * 2).padStart(2, "0")}:00`);
  const quinto = await marcar(dias[0], "17:00");
  const esperado = Math.round(combo.priceCents * 0.25);
  ok(`5º do mês sai com 75% de desconto (${combo.priceCents} → ${esperado})`, quinto.totalCents === esperado && quinto.kind === "AVULSO", `total=${quinto.totalCents} kind=${quinto.kind}`);

  console.log("\n2. Remarcação mantém o preço combinado");
  const dia2 = mesmoMes.length > 1 ? mesmoMes[1] : dias[1];
  await rescheduleBooking({ appointmentId: quinto.id, dateKey: dia2, time: "10:00" });
  const [novo] = await db.select().from(appointments).where(eq(appointments.clientUserId, u.id)).then((r) => r.filter((a) => a.status !== "CANCELADO" && a.totalCents > 0));
  ok(`depois de remarcar continua ${esperado} (não ${Math.round(esperado * 0.25)})`, !!novo && novo.totalCents === esperado, `total=${novo?.totalCents}`);
  const itens = novo ? await db.select().from(appointmentServices).where(eq(appointmentServices.appointmentId, novo.id)) : [];
  ok("item com o mesmo preço", itens.length === 1 && itens[0].priceCents === esperado, JSON.stringify(itens.map((i) => i.priceCents)));

  console.log("\n3. Sem desconto configurado, preço cheio");
  await db.update(settings).set({ memberExtraDiscountPct: 0 }).where(eq(settings.id, 1));
  const sexto = await marcar(dia2, "15:00");
  ok("5º+ sai pelo preço cheio", sexto.totalCents === combo.priceCents, `total=${sexto.totalCents}`);

  await limpar();
  console.log(`\n${p} ok, ${f} falhas`);
  await pool.end();
  process.exit(f ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
