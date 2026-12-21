// Mensalista em atraso não agenda pelo site; loja aberta até meia-noite.
import "../db/load-env";
import { db, pool } from "../db/client";
import { appointments, appointmentServices, plans, services, settings, subscriptions, users } from "../db/schema";
import { eq, like } from "drizzle-orm";
import { createBooking, BookingError } from "../lib/appointments";
import { getActiveBarbers, getAvailability, getSettings } from "../lib/schedule";
import { shopToday, addDays, weekdayOf } from "../lib/time";

let p = 0, f = 0;
const ok = (l: string, c: boolean, e = "") => (c ? (p++, console.log("  ✓ " + l)) : (f++, console.log("  ✗ " + l + " " + e)));
const erro = async (fn: () => Promise<unknown>) => { try { await fn(); return null; } catch (e) { return e instanceof BookingError ? e.message : `inesperado: ${e}`; } };

async function limpar() {
  for (const g of await db.select().from(users).where(like(users.phone, "4197088%"))) {
    for (const a of await db.select().from(appointments).where(eq(appointments.clientPhone, g.phone))) {
      await db.delete(appointmentServices).where(eq(appointmentServices.appointmentId, a.id)); await db.delete(appointments).where(eq(appointments.id, a.id));
    }
    await db.delete(subscriptions).where(eq(subscriptions.userId, g.id)); await db.delete(users).where(eq(users.id, g.id));
  }
}

async function main() {
  await limpar();
  const antes = await getSettings();
  await db.update(settings).set({ closeMinute: 1440, memberNightFrom: null, closedWeekdays: [] }).where(eq(settings.id, 1));
  const [b] = await getActiveBarbers();
  const svc = (await db.select().from(services)).find((s) => s.active && s.priceCents > 0 && s.durationMin <= 30)!;
  const plano = (await db.select().from(plans))[0];
  let dia = addDays(shopToday(), 2);
  const st = await getSettings();
  while (st.closedWeekdays.includes(weekdayOf(dia))) dia = addDays(dia, 1);

  const cria = async (fone: string, status: "INADIMPLENTE" | "ATIVA" | "CANCELADA", diasRenova: number) => {
    await db.insert(users).values({ name: "Teste " + status, phone: fone, role: "CLIENT" });
    const [u] = await db.select().from(users).where(eq(users.phone, fone));
    await db.insert(subscriptions).values({ userId: u.id, planId: plano.id, cycle: "MENSAL", status, renewsAt: new Date(Date.now() + diasRenova * 86400_000), canceledAt: status === "CANCELADA" ? new Date() : null });
    return u;
  };
  const marcar = (u: { id: number; name: string; phone: string }, publico: boolean, hora = "10:00") =>
    createBooking({ serviceIds: [svc.id], dateKey: dia, time: hora, barberId: b.id, clientName: u.name, clientPhone: u.phone, userId: u.id, skipConfirmation: true, publicRequest: publico });

  console.log("\n1. Mensalista em atraso");
  const inad = await cria("41970880001", "INADIMPLENTE", -5);
  const e1 = await erro(() => marcar(inad, true));
  ok("INADIMPLENTE não agenda pelo site", !!e1 && /venceu/.test(e1), String(e1));
  ok("balcão ainda encaixa", (await erro(() => marcar(inad, false, "11:00"))) === null);
  const vencido = await cria("41970880002", "ATIVA", -1);
  const e2 = await erro(() => marcar(vencido, true));
  ok("ATIVA com vencimento passado (antes da rotina diária) também bloqueia", !!e2 && /venceu/.test(e2), String(e2));
  const saiu = await cria("41970880003", "CANCELADA", -10);
  ok("quem cancelou o plano agenda normal (avulso)", (await erro(() => marcar(saiu, true, "12:00"))) === null);
  const emDia = await cria("41970880004", "ATIVA", 20);
  ok("mensalista em dia agenda normal", (await erro(() => marcar(emDia, true, "13:00"))) === null);

  console.log("\n2. Aberto até meia-noite");
  const av = await getAvailability({ dateKey: dia, durationMin: svc.durationMin, barberId: b.id });
  const ultimo = av.slots.filter((s) => s.available).at(-1)?.time;
  ok(`último horário livre perto da meia-noite (${ultimo})`, !!ultimo && ultimo >= "23:00", String(ultimo));
  ok("agenda às 23:30", (await erro(() => marcar(emDia, false, "23:30"))) === null);

  await db.update(settings).set({ closeMinute: antes.closeMinute, memberNightFrom: antes.memberNightFrom, closedWeekdays: antes.closedWeekdays }).where(eq(settings.id, 1));
  await limpar();
  console.log(`\n${p} ok, ${f} falhas`);
  await pool.end(); process.exit(f ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
