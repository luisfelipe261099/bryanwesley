// Vaga do plano que abre depois (cancelamento) cobre o horário que tinha
// saído avulso. Caso do Giles: 24/12 reservado, marcou 23/12 (R$ 40), cancelou o 24.
import "../db/load-env";
import { db, pool } from "../db/client";
import {
  appointmentCommissions, appointmentServices, appointments, notifications, payments,
  plans, services as sv, subscriptions, users,
} from "../db/schema";
import {
  atendimentosDoPlanoNoMes, createBooking, transitionAppointment,
} from "../lib/appointments";
import { getAvailability, getSettings } from "../lib/schedule";
import { addDays, shopTimeToUtc, shopToday, weekdayOf } from "../lib/time";
import { eq, inArray, like } from "drizzle-orm";

let p = 0, f = 0;
const ok = (l: string, c: boolean, e = "") =>
  c ? (p++, console.log("  ✓ " + l)) : (f++, console.log("  ✗ " + l + " " + e));

const FONE = "41970330001";

async function limpar() {
  const gente = await db.select({ id: users.id }).from(users).where(like(users.phone, "4197033%"));
  const ids = gente.map((g) => g.id);
  if (!ids.length) return;
  const appts = await db.select({ id: appointments.id }).from(appointments).where(inArray(appointments.clientUserId, ids));
  const a = appts.map((x) => x.id);
  if (a.length) {
    await db.delete(payments).where(inArray(payments.appointmentId, a));
    await db.delete(appointmentCommissions).where(inArray(appointmentCommissions.appointmentId, a));
    await db.delete(appointmentServices).where(inArray(appointmentServices.appointmentId, a));
    await db.delete(notifications).where(inArray(notifications.appointmentId, a));
    await db.delete(appointments).where(inArray(appointments.id, a));
  }
  await db.delete(subscriptions).where(inArray(subscriptions.userId, ids));
  await db.delete(users).where(inArray(users.id, ids));
}

async function main() {
  const gold = (await db.select().from(plans).where(eq(plans.slug, "gold")))[0];
  const limiteOriginal = gold.monthlyLimit;
  const corte = (await db.select().from(sv).where(eq(sv.slug, "corte")))[0];
  const settings = await getSettings();

  // Um mês com dias livres suficientes: começa daqui a 2 dias.
  const inicio = addDays(shopToday(), 2);
  const mes = inicio.slice(0, 7);
  const livre = async (noMes: string, dur: number) => {
    for (let i = 0; i <= 62; i++) {
      const d = addDays(inicio, i);
      if (d.slice(0, 7) !== noMes) continue;
      if (settings.closedWeekdays.includes(weekdayOf(d))) continue;
      const { slots, closed } = await getAvailability({ dateKey: d, durationMin: dur, ignorarAntecedencia: true });
      if (closed) continue;
      const s = slots.find((x) => x.available);
      if (s) return { dia: d, hora: s.time, barberId: s.barberIds[0] };
    }
    throw new Error(`sem horário livre em ${noMes}`);
  };
  const marcar = async (serviceIds: number[], noMes = mes) => {
    const dur = serviceIds.length * 60;
    const l = await livre(noMes, dur);
    return createBooking({ serviceIds, dateKey: l.dia, time: l.hora, barberId: l.barberId, clientName: "Teste Vaga", clientPhone: FONE });
  };

  await limpar();
  await db.update(plans).set({ monthlyLimit: 2 }).where(eq(plans.id, gold.id));
  try {
    await db.insert(users).values({ name: "Teste Vaga", phone: FONE, role: "CLIENT" });
    const u = (await db.select().from(users).where(eq(users.phone, FONE)))[0];
    // Vence num dia 1º: aí o período pago coincide com o mês do calendário,
    // que é o que este teste usa (o período por dia de pagamento tem o
    // teste próprio, test-ciclo-plano).
    const [ry, rm] = addDays(shopToday(), 90).split("-").map(Number);
    await db.insert(subscriptions).values({ userId: u.id, planId: gold.id, cycle: "MENSAL", status: "ATIVA", renewsAt: shopTimeToUtc(ry, rm, 1, 0) });

    const ver = async (id: number) => (await db.select().from(appointments).where(eq(appointments.id, id)))[0];
    const item = async (id: number) => (await db.select().from(appointmentServices).where(eq(appointmentServices.appointmentId, id)))[0];

    console.log("1. Cancelou um do plano: o avulso entra na vaga");
    const a1 = await marcar([corte.id]);
    const a2 = await marcar([corte.id]);
    const a3 = await marcar([corte.id]);
    const a4 = await marcar([corte.id]);
    ok("limite cheio: 3º e 4º saem avulsos", a3.totalCents > 0 && a4.totalCents > 0);
    await transitionAppointment(a2.id, "CANCELADO");
    const b3 = await ver(a3.id);
    ok("o 3º passa para o plano, sem valor", b3.totalCents === 0 && b3.kind === "ASSINANTE" && b3.subscriptionId !== null && !b3.extraCredit);
    ok("o item também zera (conta na cota)", (await item(a3.id)).priceCents === 0);
    ok("só uma vaga abriu: o 4º segue cobrado", (await ver(a4.id)).totalCents === a4.totalCents);
    ok("o limite não estoura", (await atendimentosDoPlanoNoMes(u.id, `${mes}-01`)) === 2);

    console.log("2. O que não pode mudar");
    await db.insert(payments).values({ orderNsu: `tvaga${Date.now()}`, userId: u.id, appointmentId: a4.id, kind: "AVULSO", amountCents: a4.totalCents, description: "teste", status: "PAGO", provider: "balcao" });
    await transitionAppointment(a1.id, "CANCELADO");
    ok("horário já pago fica como está", (await ver(a4.id)).totalCents === a4.totalCents);
    const a5 = await marcar([corte.id]);
    ok("a vaga continua livre para o próximo", a5.totalCents === 0);
    const a6 = await marcar([corte.id]);
    await db.insert(appointmentServices).values({ appointmentId: a6.id, serviceId: null, name: "Pomada", priceCents: 2000, durationMin: 0 });
    await transitionAppointment(a5.id, "CANCELADO");
    ok("com venda lançada no balcão, não mexe", (await ver(a6.id)).totalCents === a6.totalCents);
    await transitionAppointment(a6.id, "CANCELADO");
    ok("cancelar o próprio avulso não quebra nada", (await ver(a6.id)).status === "CANCELADO");
  } finally {
    await db.update(plans).set({ monthlyLimit: limiteOriginal }).where(eq(plans.id, gold.id));
    await limpar();
  }

  console.log(`\n${p} passaram · ${f} falharam`);
  await pool.end();
  process.exit(f ? 1 : 0);
}
main().catch(async (e) => { console.error(e); await pool.end(); process.exit(1); });
