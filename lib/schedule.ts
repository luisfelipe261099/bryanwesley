// ───────────────────────────────────────────────────────────
// Motor de agenda: quem está livre, quando, e por quê não.
// Toda a disponibilidade sai do banco — jornada da loja, agendamentos
// já gravados, bloqueios do admin e antecedência mínima.
// ───────────────────────────────────────────────────────────
import { and, eq, gte, lt, ne, inArray, notInArray, asc, sql as rawSql } from "drizzle-orm";
import { db } from "@/db/client";
import {
  appointments,
  barbers,
  barberHours,
  scheduleBlocks,
  services as servicesTable,
  settings as settingsTable,
  users,
  type Settings,
} from "@/db/schema";
import {
  shopTimeToUtc,
  parseDateKey,
  weekdayOf,
  addDays,
  shopToday,
  minutesToHHMM,
  relativeWeekday,
  labelDayMonth,
} from "./time";

/** Status que continuam ocupando a cadeira. */
export const BLOCKING_STATUSES = [
  "PENDENTE",
  "CONFIRMADO",
  "EM_ANDAMENTO",
  "CONCLUIDO",
] as const;

export async function getSettings(): Promise<Settings> {
  const row = await db.query.settings.findFirst({
    where: eq(settingsTable.id, 1),
  });
  if (row) return row;
  // Primeira leitura de um banco vazio: cria a linha única com os padrões.
  await db
    .insert(settingsTable)
    .values({ id: 1, closedWeekdays: [0, 1] })
    .onDuplicateKeyUpdate({ set: { id: rawSql`${settingsTable.id}` } });
  return (await db.query.settings.findFirst({ where: eq(settingsTable.id, 1) }))!;
}

export async function getActiveBarbers() {
  // Join explícito: `with` relacional vira LATERAL, que o TiDB não executa.
  const rows = await db
    .select({ barber: barbers, user: users })
    .from(barbers)
    .innerJoin(users, eq(users.id, barbers.userId))
    .where(eq(barbers.active, true))
    .orderBy(asc(barbers.sortOrder));
  return rows.map((r) => ({ ...r.barber, user: r.user }));
}

export async function getActiveServices() {
  return db.query.services.findMany({
    where: eq(servicesTable.active, true),
    orderBy: [asc(servicesTable.sortOrder), asc(servicesTable.id)],
  });
}

export type DayOption = {
  dateKey: string;
  weekday: string; // "Hoje" | "Amanhã" | "sex"
  dayLabel: string; // "24 out"
  closed: boolean;
};

/** Próximos dias em que a loja abre, para os chips de data. */
export function listOpenDays(s: Settings, count = 10): DayOption[] {
  const today = shopToday();
  const out: DayOption[] = [];
  for (let i = 0; i < s.maxAdvanceDays && out.length < count; i++) {
    const dateKey = addDays(today, i);
    if (s.closedWeekdays.includes(weekdayOf(dateKey))) continue;
    out.push({
      dateKey,
      weekday: relativeWeekday(dateKey, today),
      dayLabel: labelDayMonth(dateKey),
      closed: false,
    });
  }
  return out;
}

type Busy = { start: number; end: number }; // instantes em ms

/** Intervalos ocupados de um barbeiro no dia: atendimentos + bloqueios. */
async function busyIntervals(
  dateKey: string,
  barberIds: number[],
  /**
   * Remarcação: o horário que vai sair do lugar não ocupa a si mesmo. Na
   * troca de horário fixo, são as semanas do fixo antigo do membro.
   */
  ignorar?: number | number[]
) {
  const ignorarIds = ignorar === undefined ? [] : Array.isArray(ignorar) ? ignorar : [ignorar];
  const { year, month, day } = parseDateKey(dateKey);
  const dayStart = shopTimeToUtc(year, month, day, 0);
  const dayEnd = shopTimeToUtc(year, month, day, 24 * 60);

  const [appts, blocks, almocos] = await Promise.all([
    db
      .select({
        barberId: appointments.barberId,
        startsAt: appointments.startsAt,
        endsAt: appointments.endsAt,
      })
      .from(appointments)
      .where(
        and(
          inArray(appointments.barberId, barberIds),
          inArray(appointments.status, [...BLOCKING_STATUSES]),
          lt(appointments.startsAt, dayEnd),
          gte(appointments.endsAt, dayStart),
          ignorarIds.length ? notInArray(appointments.id, ignorarIds) : undefined
        )
      ),
    db
      .select({
        barberId: scheduleBlocks.barberId,
        startsAt: scheduleBlocks.startsAt,
        endsAt: scheduleBlocks.endsAt,
      })
      .from(scheduleBlocks)
      .where(
        and(
          lt(scheduleBlocks.startsAt, dayEnd),
          gte(scheduleBlocks.endsAt, dayStart)
        )
      ),
    barberIds.length
      ? db
          .select({ id: barbers.id, lunchStart: barbers.lunchStart, lunchEnd: barbers.lunchEnd })
          .from(barbers)
          .where(inArray(barbers.id, barberIds))
      : Promise.resolve([] as { id: number; lunchStart: number | null; lunchEnd: number | null }[]),
  ]);

  const byBarber = new Map<number, Busy[]>();
  for (const id of barberIds) byBarber.set(id, []);

  for (const a of appts) {
    byBarber
      .get(a.barberId)
      ?.push({ start: a.startsAt.getTime(), end: a.endsAt.getTime() });
  }
  // Almoço de cada um: ocupa a agenda dele todo dia, como um horário marcado.
  for (const a of almocos) {
    if (a.lunchStart == null || a.lunchEnd == null || a.lunchEnd <= a.lunchStart) continue;
    byBarber.get(a.id)?.push({
      start: shopTimeToUtc(year, month, day, a.lunchStart).getTime(),
      end: shopTimeToUtc(year, month, day, a.lunchEnd).getTime(),
    });
  }
  // Bloqueio sem barbeiro vale para a loja inteira.
  for (const b of blocks) {
    const interval = { start: b.startsAt.getTime(), end: b.endsAt.getTime() };
    if (b.barberId === null) {
      for (const list of byBarber.values()) list.push(interval);
    } else {
      byBarber.get(b.barberId)?.push(interval);
    }
  }
  return byBarber;
}

/**
 * Janela de trabalho de cada barbeiro no dia.
 *
 * Dia sem linha em barber_hours segue o horário da loja — é o que a tela
 * de Equipe promete ("deixe em branco para seguir o horário da loja").
 * A regra antiga tratava o dia sem linha como folga assim que existisse
 * qualquer outra linha: preencher só a terça tirava o barbeiro da agenda
 * de quarta a sábado, sem aviso. Folga agora é explícita: uma linha com
 * abertura igual ao fechamento (0–0).
 */
export async function workingWindows(
  barberIds: number[],
  weekday: number,
  s: Settings
) {
  const rows = barberIds.length
    ? await db
        .select()
        .from(barberHours)
        .where(inArray(barberHours.barberId, barberIds))
    : [];

  const out = new Map<number, { open: number; close: number } | null>();
  for (const id of barberIds) {
    const today = rows.find((r) => r.barberId === id && r.weekday === weekday);
    if (!today) {
      out.set(id, { open: s.openMinute, close: s.closeMinute });
      continue;
    }
    if (today.closeMinute <= today.openMinute) {
      out.set(id, null); // folga marcada
      continue;
    }
    // A jornada própria nunca extrapola a da loja.
    const open = Math.max(today.openMinute, s.openMinute);
    const close = Math.min(today.closeMinute, s.closeMinute);
    out.set(id, close > open ? { open, close } : null);
  }
  return out;
}

/**
 * Minutos de cadeira disponíveis num dia — a capacidade real.
 * Respeita a folga semanal da loja, a jornada de cada profissional e o
 * filtro de barbeiro: o painel dividia os minutos vendidos de UM barbeiro
 * pelos minutos da equipe inteira, e a ocupação saía muito menor do que é.
 */
export async function capacidadeDoDia(
  dateKey: string,
  barberId?: number | null,
  settings?: Settings
) {
  const s = settings ?? (await getSettings());
  if (s.closedWeekdays.includes(weekdayOf(dateKey))) return 0;
  const team = await getActiveBarbers();
  const pool = barberId ? team.filter((b) => b.id === barberId) : team;
  if (pool.length === 0) return 0;
  const janelas = await workingWindows(
    pool.map((b) => b.id),
    weekdayOf(dateKey),
    s
  );
  // Bloqueios do dia (feriado, almoço, manutenção) saem da capacidade:
  // sem isto, o feriado bloqueado aparecia como "0% de 33h" e todo dia
  // com almoço mostrava ocupação abaixo da real.
  const { year, month, day } = parseDateKey(dateKey);
  const inicioDia = shopTimeToUtc(year, month, day, 0);
  const fimDia = shopTimeToUtc(year, month, day, 24 * 60);
  const bloqueios = await db
    .select({ barberId: scheduleBlocks.barberId, startsAt: scheduleBlocks.startsAt, endsAt: scheduleBlocks.endsAt })
    .from(scheduleBlocks)
    .where(and(lt(scheduleBlocks.startsAt, fimDia), gte(scheduleBlocks.endsAt, inicioDia)));
  const emMinutos = (d: Date) =>
    Math.max(0, Math.min(24 * 60, Math.round((d.getTime() - inicioDia.getTime()) / 60_000)));

  let total = 0;
  for (const [id, j] of janelas) {
    if (!j) continue;
    // Minutos livres da janela depois de tirar os bloqueios dele e os da loja.
    const prof = pool.find((p) => p.id === id);
    const almoco =
      prof?.lunchStart != null && prof.lunchEnd != null && prof.lunchEnd > prof.lunchStart
        ? [{ a: Math.max(j.open, prof.lunchStart), b: Math.min(j.close, prof.lunchEnd) }]
        : [];
    const cortes = bloqueios
      .filter((b) => b.barberId === null || b.barberId === id)
      .map((b) => ({ a: Math.max(j.open, emMinutos(b.startsAt)), b: Math.min(j.close, emMinutos(b.endsAt)) }))
      .concat(almoco)
      .filter((c) => c.b > c.a)
      .sort((x, y) => x.a - y.a);
    let bloqueado = 0;
    let ate = j.open;
    for (const c of cortes) {
      const ini = Math.max(c.a, ate);
      if (c.b > ini) bloqueado += c.b - ini;
      ate = Math.max(ate, c.b);
    }
    total += Math.max(0, j.close - j.open - bloqueado);
  }
  return total;
}

/** Os horários da grade, do abre ao fecha ("HH:MM"). */
export function gradeDeHorarios(s: {
  openMinute: number;
  closeMinute: number;
  slotMinutes: number;
}) {
  const out: string[] = [];
  for (let m = s.openMinute; m < s.closeMinute; m += s.slotMinutes) {
    out.push(minutesToHHMM(m));
  }
  return out;
}

function overlaps(a: Busy, list: Busy[]) {
  return list.some((b) => a.start < b.end && b.start < a.end);
}

export type Slot = {
  time: string; // "HH:MM"
  minutes: number;
  available: boolean;
  reason?: "ocupado" | "antecedencia" | "fechado";
  /** Barbeiros livres nesse horário (para o modo "mais rápido"). */
  barberIds: number[];
};

export type AvailabilityResult = {
  dateKey: string;
  closed: boolean;
  /** Por que fechou: a loja não abre nesse dia, ou é a folga do barbeiro. */
  motivo?: "loja-fechada" | "folga" | "sem-equipe";
  slots: Slot[];
};

/**
 * Horários possíveis para um atendimento de `durationMin`.
 * `barberId` nulo = qualquer barbeiro (pega o primeiro livre).
 */
export async function getAvailability(opts: {
  dateKey: string;
  durationMin: number;
  barberId?: number | null;
  settings?: Settings;
  /**
   * Balcão: o encaixe feito pela equipe não passa pela antecedência mínima,
   * que existe para o cliente não marcar às 9h58 um horário das 10h. Quem
   * está atrás do balcão sabe o que está fazendo.
   */
  ignorarAntecedencia?: boolean;
  /** Remarcação: ignora o próprio agendamento (ou os do fixo antigo) ao montar a agenda. */
  ignorarAppointmentId?: number | number[];
}): Promise<AvailabilityResult> {
  const s = opts.settings ?? (await getSettings());
  const { dateKey } = opts;
  const durationMin = Math.max(opts.durationMin, s.slotMinutes);

  if (s.closedWeekdays.includes(weekdayOf(dateKey))) {
    return { dateKey, closed: true, motivo: "loja-fechada", slots: [] };
  }

  const team = await getActiveBarbers();
  const pool = opts.barberId
    ? team.filter((b) => b.id === opts.barberId)
    : team;
  if (pool.length === 0) return { dateKey, closed: true, motivo: "sem-equipe", slots: [] };

  const ids = pool.map((b) => b.id);
  const weekday = weekdayOf(dateKey);
  const [busy, windows] = await Promise.all([
    busyIntervals(dateKey, ids, opts.ignorarAppointmentId),
    workingWindows(ids, weekday, s),
  ]);

  // Barbeiro escolhido folga hoje: dia fechado para ele — mas dizer só
  // "fechado" fazia a tela anunciar que a barbearia não abre, quando na
  // verdade era a folga daquele profissional.
  if (opts.barberId && windows.get(opts.barberId) === null) {
    return { dateKey, closed: true, motivo: "folga", slots: [] };
  }

  const { year, month, day } = parseDateKey(dateKey);
  // Balcão: pula a antecedência mínima, mas não viaja no tempo — o
  // horário que já passou continua fora. A tolerância de um slot deixa
  // marcar o atendimento que está começando agora, que é o caso do
  // encaixe de quem chegou na porta.
  const earliest = opts.ignorarAntecedencia
    ? Date.now() - s.slotMinutes * 60_000
    : Date.now() + s.minAdvanceHours * 3600_000;

  const slots: Slot[] = [];
  for (
    let m = s.openMinute;
    m + durationMin <= s.closeMinute;
    m += s.slotMinutes
  ) {
    const start = shopTimeToUtc(year, month, day, m);
    const interval = {
      start: start.getTime(),
      end: start.getTime() + durationMin * 60_000,
    };

    if (interval.start < earliest) {
      slots.push({
        time: minutesToHHMM(m),
        minutes: m,
        available: false,
        reason: "antecedencia",
        barberIds: [],
      });
      continue;
    }

    const free = pool
      .filter((b) => {
        const w = windows.get(b.id);
        if (!w) return false; // folga
        if (m < w.open || m + durationMin > w.close) return false;
        return !overlaps(interval, busy.get(b.id) ?? []);
      })
      .map((b) => b.id);

    slots.push({
      time: minutesToHHMM(m),
      minutes: m,
      available: free.length > 0,
      reason: free.length > 0 ? undefined : "ocupado",
      barberIds: free,
    });
  }

  return { dateKey, closed: false, slots };
}

/** Código curto e legível para o cliente identificar o agendamento. */
export function generateCode() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 6; i++)
    out += alphabet[Math.floor(Math.random() * alphabet.length)];
  return out;
}

export { shopTimeToUtc, parseDateKey };
