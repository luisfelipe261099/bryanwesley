// ───────────────────────────────────────────────────────────
// Criação e transições de estado dos agendamentos.
// A prevenção de horário duplicado é da constraint de exclusão
// no banco; aqui traduzimos a violação para uma mensagem humana.
// ───────────────────────────────────────────────────────────
import { carregarRegras } from "./precos-server";
import { precoNoDia, precoNoHorario } from "./precos";
import { and, eq, gt, gte, inArray, isNull, lt, ne, notInArray, or } from "drizzle-orm";
import { db } from "@/db/client";
import {
  appointments,
  appointmentServices,
  barbers,
  bookingLocks,
  scheduleBlocks,
  services as servicesTable,
  subscriptions,
  users,
  payments,
  planServices,
  plans,
  appointmentCommissions,
} from "@/db/schema";
import { sql as rawSql } from "drizzle-orm";
import {
  getAvailability,
  getSettings,
  generateCode,
  workingWindows,
  BLOCKING_STATUSES,
} from "./schedule";
import { recordCommission, splitCommission } from "./commissions";
import {
  queueBookingNotifications,
  queueNotification,
  cancelPendingNotifications,
} from "./notifications";
import { avisarEquipe, avisarCliente } from "./avisos";
import { cancelarCobrancasDoAgendamento } from "./payments";
import { randomBytes } from "node:crypto";
import {
  shopTimeToUtc,
  parseDateKey,
  shopToday,
  addDays as addDaysKey,
  utcToShopParts,
  minutesToHHMM,
  labelFullDate,
} from "./time";
import { normalizePhone } from "./phone";
import { dbErrorCode, dbErrorMessage } from "./errors";
import { appointmentStatus } from "./status";

/** MySQL: chave duplicada (unicidade). */
const DUP_ENTRY = "ER_DUP_ENTRY";

// Teto de horários futuros em aberto por telefone. A agenda é pública:
// sem teto, uma pessoa (ou um script) reserva o dia inteiro e trava a
// barbearia. Quem assina marca mais vezes, então tem folga maior.
const MAX_ABERTOS_AVULSO = 4;
const MAX_ABERTOS_ASSINANTE = 12;

export class BookingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BookingError";
  }
}

/**
 * Semana do horário fixo que o plano não cobre (limite do mês atingido ou
 * horário de noite): não é reservada — nem gasta extra do membro, nem sai
 * cobrada sem ele saber.
 */
export class ForaDoPlanoError extends BookingError {
  constructor(message: string) {
    super(message);
    this.name = "ForaDoPlanoError";
  }
}

export type CreateBookingInput = {
  serviceIds: number[];
  dateKey: string;
  time: string; // "HH:MM"
  barberId?: number | null;
  clientName: string;
  clientPhone: string;
  notes?: string;
  /** Sessão do cliente, quando logado. */
  userId?: number | null;
  /**
   * Horário fixo materializado pelo sistema: não manda a confirmação
   * imediata (o membro já sabe), só os lembretes.
   */
  fromRecurring?: boolean;
  /** Remarcação: a mensagem certa é "remarcado", não "criado". */
  skipConfirmation?: boolean;
  /**
   * Marcado pelo site para outro dia: entra "aguardando pagamento" até
   * este instante (vira confirmado quando o pagamento cai; sem pagar, é
   * liberado). Os avisos de "novo agendamento" saem só com o pagamento.
   */
  aguardandoPagamentoAte?: Date | null;
  /** Horário fixo que está gerando esta ocorrência. */
  recurringSlotId?: number | null;
  /**
   * Veio do site, do cliente. Só o pedido público respeita a pausa da
   * agenda, a antecedência mínima e o limite de dias à frente: pausar a
   * agenda pública travava também o encaixe do balcão, a remarcação pelo
   * painel e a materialização do horário fixo dos membros.
   */
  publicRequest?: boolean;
  /**
   * Preços e durações congelados (remarcação): o atendimento continua
   * valendo o que foi combinado, mesmo que o catálogo tenha mudado.
   */
  frozenItems?: {
    serviceId: number;
    name: string;
    priceCents: number;
    durationMin: number;
  }[];
  /**
   * Remarcação: o agendamento que está sendo movido não conta como
   * conflito consigo mesmo, nem para o teto de horários em aberto.
   */
  ignoreAppointmentId?: number;
  /**
   * Troca de horário fixo: as semanas do fixo antigo do mesmo membro não
   * contam como conflito — elas são canceladas logo depois. Sem isto,
   * passar o fixo de 10:00 para 10:30 com o mesmo barbeiro esbarrava no
   * próprio fixo antigo e respondia "horário ocupado".
   */
  ignoreAppointmentIds?: number[];
  /**
   * Quem está fazendo (id da conta logada), para não receber aviso no
   * celular da própria ação. Sem sessão, fica em branco.
   */
  autorUserId?: number | null;
};

/** Primeiro e último instante do mês (fuso da loja) de um dia "AAAA-MM-DD". */
function limitesDoMes(dateKey: string) {
  const [y, m] = dateKey.split("-").map(Number);
  const inicio = shopTimeToUtc(y, m, 1, 0);
  const proximo = m === 12 ? shopTimeToUtc(y + 1, 1, 1, 0) : shopTimeToUtc(y, m + 1, 1, 0);
  const fimKey = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
  return { inicio, fim: proximo, inicioKey: `${y}-${String(m).padStart(2, "0")}-01`, fimKey };
}

/**
 * Pedido do Bryan: os atendimentos do plano contam pelo período pago, não
 * pelo mês do calendário. Pagou dia 11, vale de 11 a 11 do mês seguinte.
 * `ancoraKey` é o dia do vencimento do plano; o ciclo que contém `dateKey`
 * vai do vencimento anterior (incluído) ao seguinte (excluído). Mês curto:
 * dia 31 vira o último dia do mês.
 */
export function cicloPorAncora(ancoraKey: string, dateKey: string) {
  const dia = Number(ancoraKey.slice(8, 10));
  const noMes = (y: number, m: number) => {
    while (m > 12) { m -= 12; y++; }
    while (m < 1) { m += 12; y--; }
    const ultimo = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return `${y}-${String(m).padStart(2, "0")}-${String(Math.min(dia, ultimo)).padStart(2, "0")}`;
  };
  const [y, m] = dateKey.split("-").map(Number);
  let inicioKey = noMes(y, m);
  let fimKey = noMes(y, m + 1);
  if (dateKey < inicioKey) {
    fimKey = inicioKey;
    inicioKey = noMes(y, m - 1);
  }
  const em = (k: string) => {
    const [a, b, c] = k.split("-").map(Number);
    return shopTimeToUtc(a, b, c, 0);
  };
  return { inicio: em(inicioKey), fim: em(fimKey), inicioKey, fimKey };
}

/** O período do plano que contém o dia (sem plano em aberto, o mês do calendário). */
export async function cicloDoPlano(userId: number, dateKey: string) {
  const sub = await db.query.subscriptions.findFirst({
    where: and(eq(subscriptions.userId, userId), inArray(subscriptions.status, ["ATIVA", "INADIMPLENTE"])),
    orderBy: (s, { desc }) => [desc(s.startedAt)],
  });
  if (!sub) return limitesDoMes(dateKey);
  return cicloPorAncora(utcToShopParts(sub.renewsAt).dateKey, dateKey);
}

/**
 * Quantas vezes, no mês de `dateKey`, o plano já cobriu cada serviço para
 * esta pessoa: itens com preço zero de atendimentos que não foram
 * cancelados. A falta conta — a cadeira ficou reservada.
 */
export async function usoDoPlanoNoMes(
  userId: number,
  dateKey: string,
  serviceIds: number[],
  ignorar: number[] = []
) {
  const out = new Map<number, number>();
  if (serviceIds.length === 0) return out;
  const { inicio, fim } = await cicloDoPlano(userId, dateKey);
  const rows = await db
    .select({ serviceId: appointmentServices.serviceId, n: rawSql<number>`count(*)` })
    .from(appointmentServices)
    .innerJoin(appointments, eq(appointments.id, appointmentServices.appointmentId))
    .where(
      and(
        eq(appointments.clientUserId, userId),
        inArray(appointmentServices.serviceId, serviceIds),
        eq(appointmentServices.priceCents, 0),
        ne(appointments.status, "CANCELADO"),
        gte(appointments.startsAt, inicio),
        lt(appointments.startsAt, fim),
        ignorar.length ? notInArray(appointments.id, ignorar) : undefined
      )
    )
    .groupBy(appointmentServices.serviceId);
  for (const r of rows) if (r.serviceId !== null) out.set(r.serviceId, Number(r.n));
  return out;
}

/**
 * Atendimentos que o plano cobriu no mês de `dateKey` (sem contar os
 * extras): horários não cancelados com algum serviço coberto (preço zero).
 * Corte e barba na mesma visita contam uma vez.
 */
export async function atendimentosDoPlanoNoMes(userId: number, dateKey: string, ignorar: number[] = []) {
  const { inicio, fim } = await cicloDoPlano(userId, dateKey);
  const [r] = await db
    .select({ n: rawSql<number>`count(distinct ${appointments.id})` })
    .from(appointments)
    .innerJoin(appointmentServices, eq(appointmentServices.appointmentId, appointments.id))
    .where(
      and(
        eq(appointments.clientUserId, userId),
        eq(appointmentServices.priceCents, 0),
        eq(appointments.extraCredit, false),
        // Só serviço do plano conta: um serviço de preço zero fora do plano
        // não pode gastar um dos atendimentos do mês.
        rawSql`${appointmentServices.serviceId} in (select ps.service_id from plan_services ps join subscriptions s on s.plan_id = ps.plan_id where s.user_id = ${userId} and s.status = 'ATIVA')`,
        ne(appointments.status, "CANCELADO"),
        gte(appointments.startsAt, inicio),
        lt(appointments.startsAt, fim),
        ignorar.length ? notInArray(appointments.id, ignorar) : undefined
      )
    );
  return Number(r?.n ?? 0);
}

/**
 * Saiu um atendimento do plano do mês (cancelado ou remarcado para outro
 * mês) e o membro tinha usado extra nesse mês: o extra volta, porque
 * agora o limite do mês tem vaga.
 */
export async function devolverExtraDoMes(userId: number, dateKey: string) {
  try {
    const sub = await db.query.subscriptions.findFirst({
      where: and(eq(subscriptions.userId, userId), eq(subscriptions.status, "ATIVA")),
    });
    if (!sub) return;
    const plano = await db.query.plans.findFirst({ columns: { monthlyLimit: true }, where: eq(plans.id, sub.planId) });
    if (plano?.monthlyLimit == null) return;
    if ((await atendimentosDoPlanoNoMes(userId, dateKey)) >= plano.monthlyLimit) return;
    const { inicio, fim } = await cicloDoPlano(userId, dateKey);
    const [comExtra] = await db
      .select({ id: appointments.id })
      .from(appointments)
      .where(
        and(
          eq(appointments.clientUserId, userId),
          eq(appointments.extraCredit, true),
          ne(appointments.status, "CANCELADO"),
          gte(appointments.startsAt, inicio),
          lt(appointments.startsAt, fim)
        )
      )
      .orderBy(appointments.startsAt)
      .limit(1);
    if (comExtra) await db.update(appointments).set({ extraCredit: false }).where(eq(appointments.id, comExtra.id));
  } catch (e) {
    console.error("Devolver extra do mês falhou:", e);
  }
}

/**
 * Abriu vaga no plano (horário cancelado, remarcado ou fixo desligado): os
 * horários em aberto que tinham saído avulsos porque o limite estava cheio
 * passam a sair pelo plano. O preço era decidido só na hora de marcar:
 * quem tinha o dia 24 reservado, marcou o 23 (cobrado, era o 5º) e depois
 * cancelou o 24 seguia devendo o 23, com vaga sobrando no plano.
 *
 * Usa a mesma regra de quem agenda (cota, limite, noite). Não gasta extra
 * sozinho e não mexe no que já foi pago nem no que tem desconto ou venda
 * lançados no balcão.
 */
export async function recobrirPeloPlano(userId: number) {
  try {
    const sub = await db.query.subscriptions.findFirst({
      where: and(eq(subscriptions.userId, userId), eq(subscriptions.status, "ATIVA"), gt(subscriptions.renewsAt, new Date())),
    });
    if (!sub) return;
    const { year, month, day } = parseDateKey(shopToday());
    const abertos = await db
      .select({ id: appointments.id })
      .from(appointments)
      .where(
        and(
          eq(appointments.clientUserId, userId),
          eq(appointments.kind, "AVULSO"),
          gt(appointments.totalCents, 0),
          inArray(appointments.status, ["PENDENTE", "CONFIRMADO", "EM_ANDAMENTO"]),
          gte(appointments.startsAt, shopTimeToUtc(year, month, day, 0))
        )
      )
      .orderBy(appointments.startsAt);

    for (const { id } of abertos) {
      const itens = await db.select().from(appointmentServices).where(eq(appointmentServices.appointmentId, id));
      const ids = itens.map((i) => i.serviceId).filter((x): x is number => x !== null);
      if (ids.length === 0 || ids.length !== itens.length) continue;
      const appt = await db.query.appointments.findFirst({ where: eq(appointments.id, id) });
      if (!appt) continue;
      const partes = utcToShopParts(appt.startsAt);
      const cobertura = () => coberturaDoPlano(userId, sub.planId, partes.dateKey, ids, [id], partes.minutesOfDay);
      const cobre = (c: Awaited<ReturnType<typeof cobertura>>) =>
        !c.usaExtra && itens.some((i) => i.priceCents > 0 && c.cobertos.has(i.serviceId!));
      if (!cobre(await cobertura())) continue;

      // A fatura aberta cobraria o valor antigo: sai antes. Já paga, ou que
      // não deu para cancelar: o horário fica como está.
      await cancelarCobrancasDoAgendamento(id);
      const viva = await db.query.payments.findFirst({
        where: and(eq(payments.appointmentId, id), inArray(payments.status, ["PAGO", "PENDENTE"])),
      });
      if (viva) continue;

      await db.transaction(async (tx) => {
        // A mesma trava de quem agenda: duas marcações não levam a mesma vaga.
        await tx.execute(rawSql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`);
        const c = await cobertura();
        if (!cobre(c)) return;
        const novos = itens.map((i) => ({ ...i, priceCents: c.cobertos.has(i.serviceId!) ? 0 : i.priceCents }));
        const tudo = novos.every((i) => c.cobertos.has(i.serviceId!));
        const [upd] = await tx
          .update(appointments)
          .set({
            totalCents: novos.reduce((t, i) => t + i.priceCents, 0),
            kind: tudo ? "ASSINANTE" : "AVULSO",
            subscriptionId: tudo ? sub.id : null,
            ...(tudo ? { paymentMethod: null } : {}),
          })
          // Finalizado, cancelado ou com o valor mexido neste meio-tempo: não toca.
          .where(and(eq(appointments.id, id), eq(appointments.status, appt.status), eq(appointments.totalCents, appt.totalCents)));
        if (upd.affectedRows === 0) return;
        for (const i of novos) {
          await tx.update(appointmentServices).set({ priceCents: i.priceCents }).where(eq(appointmentServices.id, i.id));
        }
      });
    }
  } catch (e) {
    console.error("Recobrir pelo plano falhou:", e);
  }
}

/** Atendimentos extras que ainda restam: liberados menos os já usados. */
export async function saldoDeExtras(userId: number, ignorar: number[] = []) {
  const [u] = await db.select({ extras: users.extraVisits }).from(users).where(eq(users.id, userId));
  if (!u || u.extras <= 0) return 0;
  const [r] = await db
    .select({ n: rawSql<number>`count(*)` })
    .from(appointments)
    .where(
      and(
        eq(appointments.clientUserId, userId),
        eq(appointments.extraCredit, true),
        ne(appointments.status, "CANCELADO"),
        ignorar.length ? notInArray(appointments.id, ignorar) : undefined
      )
    );
  return Math.max(0, u.extras - Number(r?.n ?? 0));
}

/**
 * O que o plano cobre neste horário: a cota de cada serviço e, por cima,
 * o limite de atendimentos do mês. Estourou o limite: usa um extra, se o
 * membro tiver; senão, tudo sai avulso.
 */
async function coberturaDoPlano(
  ownerId: number,
  planId: number,
  dateKey: string,
  serviceIds: number[],
  ignorar: number[],
  minutoDoDia: number
): Promise<{ cobertos: Set<number>; usaExtra: boolean; descontoPct: number; doPlano: Set<number> }> {
  // Mensalista não corta pelo plano à noite: dali em diante sai avulso.
  const { memberNightFrom, memberExtraDiscountPct } = await getSettings();
  if (memberNightFrom != null && minutoDoDia >= memberNightFrom) {
    return { cobertos: new Set(), usaExtra: false, descontoPct: 0, doPlano: new Set() };
  }
  const [covers, plano] = await Promise.all([
    db.query.planServices.findMany({ where: eq(planServices.planId, planId) }),
    db.query.plans.findFirst({ columns: { monthlyLimit: true }, where: eq(plans.id, planId) }),
  ]);
  // Cota do mês (ex.: Silver, 2 cortes): o que já foi usado no mês do
  // atendimento conta, e o que passa da cota sai cobrado como avulso.
  const comCota = covers.filter((c) => c.monthlyQuota !== null && c.monthlyQuota !== undefined);
  const usados = comCota.length
    ? await usoDoPlanoNoMes(ownerId, dateKey, comCota.map((c) => c.serviceId), ignorar)
    : new Map<number, number>();
  const cobertos = new Set(
    covers
      .filter((c) => c.monthlyQuota == null || (usados.get(c.serviceId) ?? 0) < c.monthlyQuota)
      .map((c) => c.serviceId)
  );
  const doPlano = new Set(covers.map((c) => c.serviceId));
  const limite = plano?.monthlyLimit ?? null;
  // Serviço do plano cuja cota do mês acabou (ex.: 4 Combos no mês e este é
  // o 5º) sai avulso com o desconto de mensalista, igual ao limite geral.
  const pctMensalista = Math.min(100, Math.max(0, memberExtraDiscountPct ?? 0));
  const cotaAcabou = serviceIds.some((id) => doPlano.has(id) && !cobertos.has(id));
  if (limite === null || !serviceIds.some((id) => cobertos.has(id))) {
    return { cobertos, usaExtra: false, descontoPct: cotaAcabou ? pctMensalista : 0, doPlano };
  }
  const feitos = await atendimentosDoPlanoNoMes(ownerId, dateKey, ignorar);
  if (feitos < limite) return { cobertos, usaExtra: false, descontoPct: 0, doPlano };
  if ((await saldoDeExtras(ownerId, ignorar)) > 0) return { cobertos, usaExtra: true, descontoPct: 0, doPlano };
  // Acabaram os atendimentos do mês (a 5ª semana): os serviços do plano
  // saem avulsos, com o desconto de mensalista que o dono definiu.
  return { cobertos: new Set(), usaExtra: false, descontoPct: pctMensalista, doPlano };
}

/**
 * O membro está com a mensalidade vencida e sem plano em dia? Devolve a data
 * do vencimento (dd/mm) ou null. Plano cancelado pelo próprio cliente não
 * conta: ele saiu do clube, não está devendo.
 */
export async function mensalidadeEmAtraso(userId: number): Promise<string | null> {
  const subs = await db.query.subscriptions.findMany({ where: eq(subscriptions.userId, userId) });
  const agora = Date.now();
  if (subs.some((s) => s.status === "ATIVA" && s.renewsAt.getTime() > agora)) return null;
  const devendo = subs.find(
    (s) => s.status === "INADIMPLENTE" || (s.status === "ATIVA" && !s.canceledAt && s.renewsAt.getTime() <= agora)
  );
  if (!devendo) return null;
  const { dateKey } = utcToShopParts(devendo.renewsAt);
  return `${dateKey.slice(8, 10)}/${dateKey.slice(5, 7)}`;
}

/** Preço com o desconto de mensalista (arredondado ao centavo). */
export function comDesconto(precoCents: number, pct: number) {
  return pct > 0 ? Math.round((precoCents * (100 - pct)) / 100) : precoCents;
}

export async function createBooking(input: CreateBookingInput) {
  const settings = await getSettings();
  if (input.publicRequest && !settings.acceptingBookings) {
    throw new BookingError(
      "A agenda está temporariamente fechada para novos agendamentos."
    );
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dateKey) || addDaysKey(input.dateKey, 0) !== input.dateKey) {
    throw new BookingError("Escolha um dia.");
  }
  if (input.publicRequest) {
    // O limite de dias à frente só valia para os chips da tela: pela ação
    // dava para reservar 2030.
    const limite = addDaysKey(shopToday(), settings.maxAdvanceDays);
    if (input.dateKey > limite) {
      throw new BookingError(
        `A agenda abre até ${settings.maxAdvanceDays} dias à frente. Escolha uma data mais próxima.`
      );
    }
  }

  if (input.serviceIds.length === 0) {
    throw new BookingError("Escolha ao menos um serviço.");
  }

  const chosen = await db.query.services.findMany({
    where: and(
      inArray(servicesTable.id, input.serviceIds),
      eq(servicesTable.active, true)
    ),
  });
  if (chosen.length !== input.serviceIds.length) {
    // Dizer qual saiu: "algum serviço" deixava o cliente clicando de novo
    // no mesmo combo e recebendo o mesmo erro para sempre.
    const encontrados = new Set(chosen.map((s) => s.id));
    const faltando = await db.query.services.findMany({
      where: inArray(
        servicesTable.id,
        input.serviceIds.filter((id) => !encontrados.has(id))
      ),
    });
    const nomes = faltando.map((s) => s.name).join(", ");
    throw new BookingError(
      nomes
        ? `${nomes} saiu do catálogo. Escolha outro serviço.`
        : "Algum serviço escolhido não está mais disponível."
    );
  }

  // Na remarcação vale o que foi combinado, não o catálogo de hoje: o
  // cliente só mudou de horário e não pode receber preço novo (nem ver a
  // duração mudar) por causa de um reajuste no meio do caminho.
  const congelado = new Map(
    (input.frozenItems ?? []).map((i) => [i.serviceId, i])
  );
  // Fora da remarcação, o preço é o do turno escolhido (noite, sábado…),
  // ou o do catálogo quando nenhuma regra vale para esse dia e hora.
  const regras = await carregarRegras(chosen.map((s) => s.id));
  // Preço congelado zero é o do item que o plano cobria: se agora ele não
  // é mais coberto (plano acabou, cota do mês estourou), vale a tabela.
  const preco = (s: { id: number; priceCents: number }) => {
    const c = congelado.get(s.id)?.priceCents;
    return c !== undefined && c > 0 ? c : precoNoDia(s, regras, input.dateKey, input.time);
  };
  const duracao = (s: { id: number; durationMin: number }) =>
    congelado.get(s.id)?.durationMin ?? s.durationMin;

  const durationMin = chosen.reduce((acc, s) => acc + duracao(s), 0);
  const phone = normalizePhone(input.clientPhone);

  // De quem é este telefone. Antes o plano só era procurado quando havia
  // sessão de cliente, então o encaixe feito pelo barbeiro e o próprio
  // assinante deslogado saíam como avulso, com o preço cheio no WhatsApp e
  // no faturamento. O telefone é a chave do cadastro: dá para saber sem
  // sessão nenhuma.
  //
  // A conta da sessão só vale quando o telefone digitado é o dela: o membro
  // logado que troca nome e WhatsApp no formulário para marcar para o
  // amigo (ou o pai, para o filho) não pode estender o plano a outra
  // pessoa — o plano é individual. Aí o dono é quem tem aquele telefone.
  let ownerId: number | null = null;
  if (input.userId) {
    const conta = await db.query.users.findFirst({
      columns: { id: true, phone: true },
      where: eq(users.id, input.userId),
    });
    if (conta && normalizePhone(conta.phone) === phone) ownerId = conta.id;
  }
  if (!ownerId) {
    const dono = await db.query.users.findFirst({ where: eq(users.phone, phone) });
    if (dono) ownerId = dono.id;
  }
  const ignorados = [
    ...(input.ignoreAppointmentId ? [input.ignoreAppointmentId] : []),
    ...(input.ignoreAppointmentIds ?? []),
  ];

  // Assinatura ativa cobre os serviços do plano — nesse caso não há cobrança.
  // Vencida conta como vencida mesmo antes da rotina diária virar o status:
  // quem marcava no dia do vencimento, antes dela rodar, saía coberto.
  const subscription = ownerId
    ? await db.query.subscriptions.findFirst({
        where: and(
          eq(subscriptions.userId, ownerId),
          eq(subscriptions.status, "ATIVA"),
          gt(subscriptions.renewsAt, new Date())
        ),
      })
    : undefined;

  // Pedido do Bryan: mensalista com a mensalidade em atraso não agenda pelo
  // site (nem como avulso) até pagar. A equipe ainda pode encaixar no
  // balcão, e remarcar um horário que já existia continua valendo.
  if (!subscription && ownerId && input.publicRequest && !input.fromRecurring && !input.ignoreAppointmentId) {
    const atrasada = await mensalidadeEmAtraso(ownerId);
    if (atrasada) {
      throw new BookingError(
        `Sua mensalidade do clube venceu em ${atrasada}. Pague pelo app (na sua área, em "Pagar") para voltar a agendar, ou fale com a barbearia.`
      );
    }
  }

  // Pedido do Bryan: mensalista não marca à noite de jeito nenhum (nem
  // pagando). Vale para o que o próprio cliente marca ou remarca pelo site;
  // o encaixe da equipe continua podendo (e sai avulso).
  if (subscription && input.publicRequest && !input.fromRecurring) {
    const { memberNightFrom } = await getSettings();
    const [h0, m0] = input.time.split(":").map(Number);
    if (memberNightFrom != null && h0 * 60 + m0 >= memberNightFrom) {
      const hhmm = `${String(Math.floor(memberNightFrom / 60)).padStart(2, "0")}:${String(memberNightFrom % 60).padStart(2, "0")}`;
      throw new BookingError(
        `Mensalista marca só antes das ${hhmm}: a partir desse horário a agenda é só para avulsos. Escolha um horário mais cedo.`
      );
    }
  }

  let coveredIds = new Set<number>();
  let usaExtra = false;
  let descontoPct = 0;
  let doPlano = new Set<number>();
  if (subscription) {
    const [hh, mm] = input.time.split(":").map(Number);
    const c = await coberturaDoPlano(ownerId!, subscription.planId, input.dateKey, chosen.map((x) => x.id), ignorados, hh * 60 + mm);
    coveredIds = c.cobertos;
    usaExtra = c.usaExtra;
    descontoPct = c.descontoPct;
    doPlano = c.doPlano;
  }
  // O que sai cobrado: zero no que o plano cobre; no serviço do plano que
  // passou do limite do mês, o desconto de mensalista.
  // O preço já combinado (remarcação) é mantido como está: ele já tem o
  // desconto, e aplicar de novo fazia R$ 15 virar R$ 3,75.
  const precoFinal = (s: { id: number; priceCents: number }) => {
    if (coveredIds.has(s.id)) return 0;
    const combinado = congelado.get(s.id)?.priceCents;
    if (combinado !== undefined && combinado > 0) return combinado;
    return doPlano.has(s.id) ? comDesconto(preco(s), descontoPct) : preco(s);
  };
  const allCovered =
    !!subscription && chosen.every((s) => coveredIds.has(s.id));
  if (input.fromRecurring && (!allCovered || usaExtra)) {
    throw new ForaDoPlanoError(
      "O plano não cobre esta semana (limite de atendimentos do mês ou horário da noite)."
    );
  }

  // O teto existe para conter abuso da agenda pública. O balcão (admin e
  // barbeiro) não passa por ele — o cliente que pede para deixar marcado
  // o corte de cada semana do mês é atendimento, não abuso — e o horário
  // fixo, materializado pelo próprio sistema, também não.
  if (input.publicRequest && !input.fromRecurring) {
    const teto = subscription ? MAX_ABERTOS_ASSINANTE : MAX_ABERTOS_AVULSO;
    const abertos = await db
      .select({ total: rawSql<number>`count(*)` })
      .from(appointments)
      .where(
        and(
          eq(appointments.clientPhone, phone),
          inArray(appointments.status, ["PENDENTE", "CONFIRMADO"]),
          gt(appointments.startsAt, new Date()),
          // As semanas do horário fixo não são abuso: contadas, o membro
          // com fixo semanal mal conseguia marcar um extra ou remarcar.
          isNull(appointments.recurringSlotId),
          ignorados.length ? notInArray(appointments.id, ignorados) : undefined
        )
      );
    if (Number(abertos[0]?.total ?? 0) >= teto) {
      throw new BookingError(
        `Você já tem ${teto} horários marcados. Cancele um antes de marcar outro ou fale com a barbearia.`
      );
    }
  }

  const totalCents = allCovered
    ? 0
    : chosen.reduce((acc, s) => acc + precoFinal(s), 0);

  // Confere a disponibilidade e resolve "mais rápido" para um barbeiro real.
  const availability = await getAvailability({
    dateKey: input.dateKey,
    durationMin,
    barberId: input.barberId ?? null,
    settings,
    ignorarAppointmentId: ignorados.length ? ignorados : undefined,
    // Encaixe do balcão vale aqui também. Sem isto a tela da equipe
    // oferecia o horário (ela consulta ignorando a antecedência) e a
    // gravação recusava logo depois, dizendo que faltava antecedência.
    ignorarAntecedencia: !input.publicRequest,
  });
  if (availability.closed) {
    throw new BookingError(
      availability.motivo === "folga"
        ? "Esse profissional não atende nesse dia. Escolha outro dia ou outro barbeiro."
        : availability.motivo === "sem-equipe"
          ? "Não há barbeiro atendendo nesse dia."
          : "A barbearia não abre nesse dia."
    );
  }
  const slot = availability.slots.find((s) => s.time === input.time);
  if (!slot) {
    throw new BookingError("Horário fora da jornada de atendimento.");
  }
  if (!slot.available) {
    throw new BookingError(
      slot.reason === "antecedencia"
        ? `Esse horário exige ao menos ${settings.minAdvanceHours}h de antecedência.`
        : "Esse horário acabou de ser preenchido. Escolha outro."
    );
  }

  // "Mais rápido" tem candidatos, não um escolhido. Fixar o primeiro
  // livre fazia dois pedidos simultâneos disputarem a mesma cadeira, e o
  // segundo ouvia "esse horário acabou de ser reservado" com a cadeira do
  // lado vazia. Perdendo a disputa, o pedido tenta o próximo candidato.
  const candidatos = input.barberId ? [input.barberId] : slot.barberIds;
  if (candidatos.length === 0) {
    throw new BookingError("Nenhum barbeiro livre nesse horário.");
  }
  let barberId = candidatos[0];

  const { year, month, day } = parseDateKey(input.dateKey);
  const startsAt = shopTimeToUtc(year, month, day, slot.minutes);
  const endsAt = new Date(startsAt.getTime() + durationMin * 60_000);

  // Cliente sem conta vira um registro "leve": dá pra reconhecê-lo na
  // próxima visita e ele pode assumir a conta depois definindo senha.
  let clientUserId = ownerId;
  if (!clientUserId) {
    try {
      const [{ id }] = await db
        .insert(users)
        .values({ name: input.clientName.trim(), phone, role: "CLIENT" })
        .$returningId();
      clientUserId = id;
    } catch (err) {
      // Dois pedidos do mesmo telefone novo ao mesmo tempo (duplo toque,
      // duas abas): o outro criou o cadastro um instante antes. Usa o dele
      // em vez de devolver um erro genérico.
      if (dbErrorCode(err) !== DUP_ENTRY) throw err;
      const dono = await db.query.users.findFirst({ where: eq(users.phone, phone) });
      if (!dono) throw err;
      clientUserId = dono.id;
    }
  }

  // Poucas tentativas cobrem a colisão rara do código de 6 letras, e a
  // troca de candidato quando outro pedido leva a cadeira primeiro.
  let candidato = 0;
  for (let attempt = 0; attempt < 3 + candidatos.length; attempt++) {
  barberId = candidatos[candidato];
  const barber = await db.query.barbers.findFirst({
    where: and(eq(barbers.id, barberId), eq(barbers.active, true)),
  });
  if (!barber) throw new BookingError("Barbeiro indisponível.");

  // Percentual base do barbeiro congelado agora: se ele mudar depois, este
  // atendimento mantém a divisão combinada no dia. A faixa de meta fica de
  // fora — ela é decidida no fechamento, pelo mês do atendimento; gravada
  // aqui, a faixa batida em janeiro valia para os horários de fevereiro.
  const barberPct = barber.commissionPct ?? settings.defaultBarberPct;

  try {
    const appt = await db.transaction(async (tx) => {
      // Trava por (barbeiro, dia): serializa as reservas concorrentes.
      // Funciona igual em Postgres e MySQL/TiDB.
      // INSERT ... ON DUPLICATE KEY UPDATE sem efeito = "cria se não existir".
      await tx
        .insert(bookingLocks)
        .values({ barberId, dateKey: input.dateKey })
        .onDuplicateKeyUpdate({ set: { dateKey: rawSql`${bookingLocks.dateKey}` } });
      await tx.execute(
        rawSql`SELECT 1 FROM booking_locks WHERE barber_id = ${barberId} AND date_key = ${input.dateKey} FOR UPDATE`
      );

      // Membro: trava o cadastro dele e reconfere o limite do mês e os
      // extras. Duas marcações ao mesmo tempo (duas abas, outro barbeiro ou
      // o horário fixo rodando) liam o mesmo saldo e passavam as duas.
      if (subscription && ownerId) {
        await tx.execute(rawSql`SELECT id FROM users WHERE id = ${ownerId} FOR UPDATE`);
        const [h2, m2] = input.time.split(":").map(Number);
        const agora = await coberturaDoPlano(ownerId, subscription.planId, input.dateKey, chosen.map((x) => x.id), ignorados, h2 * 60 + m2);
        const mudou =
          agora.usaExtra !== usaExtra ||
          chosen.some((x) => agora.cobertos.has(x.id) !== coveredIds.has(x.id));
        if (mudou) {
          throw new BookingError("Seu plano acabou de mudar (outro horário foi marcado agora). Tente de novo.");
        }
      }

      // Reconfere o horário já dentro da trava — quem entrou antes ganhou.
      // FOR UPDATE é obrigatório aqui: no TiDB (transação pessimista) um
      // SELECT comum lê o snapshot tirado no BEGIN, ou seja, de ANTES de
      // esperarmos a trava — e não enxergaria a reserva que a outra
      // transação acabou de gravar. A leitura com trava vê o dado atual.
      // No InnoDB tanto faz (o snapshot nasce na primeira leitura), e o
      // teste de corrida local passa dos dois jeitos — por isso o cuidado.
      const [clash] = await tx
        .select({ id: appointments.id })
        .from(appointments)
        .where(
          and(
            eq(appointments.barberId, barberId),
            inArray(appointments.status, [
              "PENDENTE",
              "CONFIRMADO",
              "EM_ANDAMENTO",
              "CONCLUIDO",
            ]),
            // Operadores tipados: o Drizzle serializa o Date pelo tipo da coluna.
            lt(appointments.startsAt, endsAt),
            gt(appointments.endsAt, startsAt),
            // O horário que está sendo remarcado não conflita consigo
            // mesmo: é ele que vai sair do lugar.
            ignorados.length ? notInArray(appointments.id, ignorados) : undefined
          )
        )
        .limit(1)
        .for("update");
      if (clash) {
        throw new BookingError(
          "Esse horário acabou de ser reservado por outra pessoa. Escolha outro."
        );
      }

      const [{ id: createdId }] = await tx
        .insert(appointments)
        .values({
          code: generateCode(),
          checkinToken: randomBytes(16).toString("hex"),
          clientUserId,
          clientName: input.clientName.trim(),
          clientPhone: phone,
          barberId,
          startsAt,
          endsAt,
          durationMin,
          totalCents,
          // Só quando há o que pagar: horário do plano não espera nada.
          status: input.aguardandoPagamentoAte && totalCents > 0 ? "AGUARDANDO_PAGAMENTO" : "CONFIRMADO",
          payBy: input.aguardandoPagamentoAte && totalCents > 0 ? input.aguardandoPagamentoAte : null,
          kind: allCovered ? "ASSINANTE" : "AVULSO",
          subscriptionId: allCovered ? subscription!.id : null,
          barberPctSnapshot: barberPct,
          notes: input.notes?.trim() || null,
          recurringSlotId: input.recurringSlotId ?? null,
          // Só marca o extra quando algum serviço saiu mesmo pelo plano.
          extraCredit: usaExtra && chosen.some((x) => coveredIds.has(x.id)),
        })
        .$returningId();

      await tx.insert(appointmentServices).values(
        chosen.map((s) => ({
          appointmentId: createdId,
          serviceId: s.id,
          name: congelado.get(s.id)?.name ?? s.name,
          priceCents: precoFinal(s),
          durationMin: duracao(s),
        }))
      );

      const created = await tx.query.appointments.findFirst({
        where: eq(appointments.id, createdId),
      });
      if (!created) throw new Error("Agendamento gravado mas não relido.");
      return created;
    });

    // Confirmação + lembretes. Falha de notificação não derruba o
    // agendamento: o horário já está garantido.
    try {
      await queueBookingNotifications(appt, barber.shortName, {
        skipConfirmation: !!input.fromRecurring || !!input.skipConfirmation || appt.status === "AGUARDANDO_PAGAMENTO",
      });
    } catch (e) {
      console.error("Falha ao enfileirar notificações:", e);
    }

    // Aviso no celular, na hora: equipe e cliente. O horário fixo
    // materializado pela varredura não avisa (seria um por semana, de
    // madrugada); a remarcação avisa de "remarcado", em rescheduleBooking.
    if (!input.fromRecurring && !input.skipConfirmation && appt.status !== "AGUARDANDO_PAGAMENTO") {
      const ctx = { autorUserId: input.autorUserId, barberName: barber.shortName };
      await Promise.all([avisarEquipe("criado", appt, ctx), avisarCliente("AGENDAMENTO_CRIADO", appt, ctx)]);
    }

    return appt;
  } catch (err) {
    if (
      dbErrorCode(err) === DUP_ENTRY &&
      dbErrorMessage(err).includes("appointments_code_unique")
    ) {
      continue; // colisão do código curto: tenta de novo
    }
    // Perdeu a cadeira para outro pedido, mas havia mais de um livre:
    // tenta o próximo em vez de recusar o cliente.
    if (err instanceof BookingError && candidato + 1 < candidatos.length) {
      candidato++;
      continue;
    }
    throw err;
  }
  }
  throw new BookingError("Não foi possível gerar o código. Tente novamente.");
}

/**
 * Remarca um atendimento: cancela o antigo e cria o novo com os mesmos
 * serviços, passando pela mesma trava de conflito. Se o horário novo não
 * estiver livre, nada muda — o cliente não perde o que já tinha.
 */
export async function rescheduleBooking(input: {
  appointmentId: number;
  dateKey: string;
  time: string;
  barberId?: number | null;
  /**
   * Pedido do próprio cliente: vale o mesmo que agendar pelo site — limite
   * de dias, antecedência mínima e agenda pausada. Sem isto, remarcando dava
   * para levar o horário para daqui a meses ou para daqui a 10 minutos.
   */
  publicRequest?: boolean;
  /** Quem remarca não recebe o aviso da própria remarcação. */
  autorUserId?: number | null;
}) {
  const appt = await db.query.appointments.findFirst({
    where: eq(appointments.id, input.appointmentId),
  });
  if (!appt) throw new BookingError("Agendamento não encontrado.");
  if (["CONCLUIDO", "CANCELADO", "NO_SHOW"].includes(appt.status)) {
    throw new BookingError("Esse atendimento já foi encerrado.");
  }
  // Já começou: o cliente está na cadeira. Remarcar mandaria "seu horário
  // foi remarcado" a quem está sendo atendido.
  if (appt.status === "EM_ANDAMENTO") {
    throw new BookingError("Esse atendimento já começou — não dá para remarcar. Para trocar o serviço, use Mudar serviços.");
  }

  const items = await db
    .select()
    .from(appointmentServices)
    .where(eq(appointmentServices.appointmentId, appt.id));
  const serviceIds = items
    .map((i) => i.serviceId)
    .filter((id): id is number => id !== null);
  if (serviceIds.length === 0) {
    throw new BookingError("Não dá para remarcar: os serviços saíram do catálogo.");
  }

  // O novo horário nasce ANTES de o antigo cair.
  //
  // A ordem inversa (cancelar e depois criar) tinha um instante em que o
  // cliente não tinha horário nenhum: uma queda entre as duas escritas —
  // ou um erro fora do alcance do rollback — o deixava sem nada, e sem
  // ninguém para avisar. Agora o pior caso é o oposto e reversível: dois
  // horários marcados, que o painel mostra e a barbearia resolve. O
  // próprio agendamento não conflita consigo mesmo (ignoreAppointmentId).
  let novo = await createBooking({
    serviceIds,
    dateKey: input.dateKey,
    time: input.time,
    barberId: input.barberId ?? appt.barberId,
    clientName: appt.clientName,
    clientPhone: appt.clientPhone,
    userId: appt.clientUserId,
    notes: appt.notes ?? undefined,
    skipConfirmation: true,
    // O que foi combinado continua valendo, preço e duração.
    frozenItems: items
      .filter((i) => i.serviceId !== null)
      .map((i) => ({
        serviceId: i.serviceId as number,
        name: i.name,
        priceCents: i.priceCents,
        durationMin: i.durationMin,
      })),
    // Remarcar uma ocorrência do horário fixo mantém o vínculo, senão a
    // varredura seguinte enxerga a semana "livre" e reserva de novo.
    recurringSlotId: appt.recurringSlotId,
    ignoreAppointmentId: appt.id,
    publicRequest: input.publicRequest,
    autorUserId: input.autorUserId,
  });

  // Agora o antigo sai. O UPDATE é condicionado ao estado lido: se o
  // barbeiro concluiu o atendimento no meio do caminho, a remarcação não
  // pode apagar a conclusão — e aí quem sai é o horário novo.
  const [liberado] = await db
    .update(appointments)
    .set({ status: "CANCELADO" })
    .where(and(eq(appointments.id, appt.id), eq(appointments.status, appt.status)));
  if (liberado.affectedRows === 0) {
    await db
      .update(appointments)
      .set({ status: "CANCELADO" })
      .where(eq(appointments.id, novo.id));
    await cancelPendingNotifications(novo.id);
    throw new BookingError(
      "Esse horário mudou de situação enquanto você remarcava. Abra de novo para ver como ficou."
    );
  }

  await cancelPendingNotifications(appt.id);
  // Remarcado para outro mês: o mês de antes pode ter ganhado vaga.
  if (appt.clientUserId && !appt.extraCredit) {
    await devolverExtraDoMes(appt.clientUserId, utcToShopParts(appt.startsAt).dateKey);
  }

  // O pagamento (pago ou em aberto) acompanha o horário novo, e a forma
  // escolhida também: quem pagou o Pix não pode aparecer devendo.
  try {
    // Valor mudou (ex.: saiu da noite e agora o plano cobre): a fatura em
    // aberto do valor antigo sai antes de mudar de horário.
    if (novo.totalCents !== appt.totalCents) await cancelarCobrancasDoAgendamento(appt.id);
    await db.update(payments).set({ appointmentId: novo.id }).where(eq(payments.appointmentId, appt.id));
    if (appt.paymentMethod && novo.totalCents > 0) {
      await db.update(appointments).set({ paymentMethod: appt.paymentMethod }).where(eq(appointments.id, novo.id));
    }
  } catch (e) {
    console.error("Remarcação: não deu para levar o pagamento junto:", e);
  }
  // Saiu de um período do plano para outro: a vaga que ficou pode cobrir
  // um horário que tinha saído avulso.
  if (appt.clientUserId) await recobrirPeloPlano(appt.clientUserId);

  // O link e o QR que o cliente guardou passam a abrir o horário novo:
  // apontando para o antigo, diziam "Agendamento cancelado" a quem só
  // tinha mudado de horário — e o cliente não vinha ou marcava de novo.
  // O token do horário novo ainda não foi mostrado a ninguém.
  if (appt.checkinToken) {
    try {
      await db.update(appointments).set({ checkinToken: null }).where(eq(appointments.id, appt.id));
      await db.update(appointments).set({ checkinToken: appt.checkinToken }).where(eq(appointments.id, novo.id));
      const relido = await db.query.appointments.findFirst({ where: eq(appointments.id, novo.id) });
      if (relido) novo = relido;
    } catch (e) {
      console.error("Remarcação: não deu para manter o link do cliente:", e);
    }
  }

  try {
    // Com o nome do barbeiro: a remarcação pode ter trocado de
    // profissional, e a mensagem sem nome deixava o cliente achando que
    // continuava com o mesmo.
    const prof = await db.query.barbers.findFirst({
      where: eq(barbers.id, novo.barberId),
    });
    await queueNotification({
      kind: "AGENDAMENTO_REMARCADO",
      appointment: novo,
      barberName: prof?.shortName,
    });
    // O aviso substitui o "Novo agendamento" do horário antigo nos
    // aparelhos; se trocou de barbeiro, o antigo também fica sabendo.
    const ctx = {
      autorUserId: input.autorUserId,
      barberName: prof?.shortName,
      substituiId: appt.id,
      barbeiroAnteriorId: appt.barberId,
    };
    await Promise.all([
      avisarEquipe("remarcado", novo, ctx),
      avisarCliente("AGENDAMENTO_REMARCADO", novo, ctx),
    ]);
  } catch (e) {
    console.error("Falha ao avisar remarcação:", e);
  }
  return novo;
}

/**
 * Troca os serviços de um atendimento já marcado.
 *
 * Acontece o tempo todo no balcão: o cliente sentou para cortar e pede
 * barba também. Sem isto o jeito era cancelar e marcar de novo — o que
 * dispara um "seu horário foi cancelado" no WhatsApp, perde o código e
 * some com o histórico do horário.
 *
 * O horário de início não muda; o que muda é a duração (e o preço). Se o
 * atendimento passar a invadir o próximo da cadeira, ou o fim do
 * expediente, a troca é recusada com o motivo.
 */
export async function updateAppointmentServices(input: {
  appointmentId: number;
  serviceIds: number[];
}) {
  if (input.serviceIds.length === 0) {
    throw new BookingError("Escolha ao menos um serviço.");
  }

  const appt = await db.query.appointments.findFirst({
    where: eq(appointments.id, input.appointmentId),
  });
  if (!appt) throw new BookingError("Agendamento não encontrado.");
  if (["CONCLUIDO", "CANCELADO", "NO_SHOW"].includes(appt.status)) {
    throw new BookingError(
      "Esse atendimento já foi encerrado. Só dá para mudar o que ainda está em aberto."
    );
  }

  const chosen = await db.query.services.findMany({
    where: and(
      inArray(servicesTable.id, input.serviceIds),
      eq(servicesTable.active, true)
    ),
  });
  if (chosen.length !== input.serviceIds.length) {
    throw new BookingError("Algum serviço escolhido não está mais no catálogo.");
  }

  const settings = await getSettings();
  const durationMin = Math.max(
    chosen.reduce((acc, s) => acc + s.durationMin, 0),
    settings.slotMinutes
  );
  const endsAt = new Date(appt.startsAt.getTime() + durationMin * 60_000);

  // Não pode passar do fim do expediente — nem o da loja, nem o do
  // profissional, que pode ter jornada própria.
  const partes = utcToShopParts(appt.startsAt);
  const inicio = partes.minutesOfDay;
  const janelas = await workingWindows([appt.barberId], partes.weekday, settings);
  const fimDoTurno = janelas.get(appt.barberId)?.close ?? settings.closeMinute;
  if (inicio + durationMin > fimDoTurno) {
    throw new BookingError(
      `Com esses serviços o atendimento passa do fim do expediente (${minutesToHHMM(
        fimDoTurno
      )}). Remarque para um horário mais cedo.`
    );
  }

  // Nem invadir o próximo horário da mesma cadeira.
  const [depois] = await db
    .select({ id: appointments.id, startsAt: appointments.startsAt })
    .from(appointments)
    .where(
      and(
        eq(appointments.barberId, appt.barberId),
        ne(appointments.id, appt.id),
        inArray(appointments.status, [...BLOCKING_STATUSES]),
        lt(appointments.startsAt, endsAt),
        gt(appointments.endsAt, appt.startsAt)
      )
    )
    .limit(1);
  if (depois) {
    throw new BookingError(
      "Com esses serviços o atendimento passa por cima do próximo horário dessa cadeira."
    );
  }

  // Nem por cima de um bloqueio (almoço, manutenção, folga).
  const [bloqueio] = await db
    .select({ id: scheduleBlocks.id, reason: scheduleBlocks.reason })
    .from(scheduleBlocks)
    .where(
      and(
        lt(scheduleBlocks.startsAt, endsAt),
        gt(scheduleBlocks.endsAt, appt.startsAt),
        or(
          eq(scheduleBlocks.barberId, appt.barberId),
          isNull(scheduleBlocks.barberId)
        )
      )
    )
    .limit(1);
  if (bloqueio) {
    throw new BookingError(
      `Com esses serviços o atendimento entra num horário bloqueado${
        bloqueio.reason ? ` (${bloqueio.reason})` : ""
      }.`
    );
  }

  // Preço: o que o plano do cliente cobre continua sem cobrança.
  const dono = appt.clientUserId
    ? appt.clientUserId
    : (await db.query.users.findFirst({ where: eq(users.phone, appt.clientPhone) }))?.id ?? null;
  const assinatura = dono
    ? await db.query.subscriptions.findFirst({
        where: and(
          eq(subscriptions.userId, dono),
          eq(subscriptions.status, "ATIVA"),
          gt(subscriptions.renewsAt, new Date())
        ),
      })
    : undefined;
  // A mesma cota e o mesmo limite do mês de quem agenda: sem eles, mudar
  // os serviços no balcão zerava o terceiro corte de um Silver.
  let cobertos = new Set<number>();
  let usaExtra = false;
  let descontoPct = 0;
  let doPlano = new Set<number>();
  if (assinatura) {
    const c = await coberturaDoPlano(dono!, assinatura.planId, partes.dateKey, chosen.map((x) => x.id), [appt.id], partes.minutesOfDay);
    cobertos = c.cobertos;
    usaExtra = c.usaExtra;
    descontoPct = c.descontoPct;
    doPlano = c.doPlano;
  }
  // O que já estava no horário mantém o preço combinado; só o que entra
  // agora vai pela tabela de hoje.
  const atuais = await db
    .select({ serviceId: appointmentServices.serviceId, priceCents: appointmentServices.priceCents })
    .from(appointmentServices)
    .where(eq(appointmentServices.appointmentId, appt.id));
  const combinado = new Map(
    atuais.filter((i) => i.serviceId !== null && i.priceCents > 0).map((i) => [i.serviceId as number, i.priceCents])
  );
  const regras = await carregarRegras(chosen.map((s) => s.id));
  const precoDe = (s: { id: number; priceCents: number }) => {
    if (cobertos.has(s.id)) return 0;
    const combinadoAntes = combinado.get(s.id);
    if (combinadoAntes !== undefined) return combinadoAntes;
    const cheio = precoNoHorario(s, regras, partes.weekday, partes.minutesOfDay);
    return doPlano.has(s.id) ? comDesconto(cheio, descontoPct) : cheio;
  };
  const tudoCoberto = !!assinatura && chosen.every((s) => cobertos.has(s.id));
  // Desconto e venda extra lançados no "Cobrar" (linhas sem serviço)
  // continuam valendo quando os serviços mudam.
  const ajustes = tudoCoberto
    ? []
    : await db
        .select()
        .from(appointmentServices)
        .where(and(eq(appointmentServices.appointmentId, appt.id), isNull(appointmentServices.serviceId)));
  const totalCents = tudoCoberto
    ? 0
    : Math.max(0, chosen.reduce((acc, s) => acc + precoDe(s), 0) + ajustes.reduce((t, a) => t + a.priceCents, 0));

  await db
    .update(appointments)
    .set({
      endsAt,
      durationMin,
      totalCents,
      kind: tudoCoberto ? "ASSINANTE" : "AVULSO",
      subscriptionId: tudoCoberto ? assinatura!.id : null,
      extraCredit: usaExtra && chosen.some((x) => cobertos.has(x.id)),
    })
    .where(eq(appointments.id, appt.id));

  // O snapshot de serviços é reescrito: é ele que vira a comissão e a
  // linha do relatório quando o atendimento fechar.
  await db
    .delete(appointmentServices)
    .where(eq(appointmentServices.appointmentId, appt.id));
  await db.insert(appointmentServices).values([
    ...chosen.map((s) => ({
      appointmentId: appt.id,
      serviceId: s.id,
      name: s.name,
      priceCents: precoDe(s),
      durationMin: s.durationMin,
    })),
    ...ajustes.map((a) => ({
      appointmentId: appt.id,
      serviceId: null,
      name: a.name,
      priceCents: a.priceCents,
      durationMin: 0,
    })),
  ]);

  // Mudou o valor: a fatura em aberto (Pix/cartão) cobraria o antigo. Sai,
  // e o cliente gera outra com o valor novo na tela da confirmação.
  if (totalCents !== appt.totalCents) {
    await cancelarCobrancasDoAgendamento(appt.id);
  }

  return (await db.query.appointments.findFirst({
    where: eq(appointments.id, appt.id),
  }))!;
}

/** Transições de estado permitidas, para não pular etapas. */
type ApptStatusName = (typeof appointments.$inferSelect)["status"];

const ALLOWED: Record<ApptStatusName, ApptStatusName[]> = {
  PENDENTE: ["CONFIRMADO", "CANCELADO", "NO_SHOW"],
  CONFIRMADO: ["EM_ANDAMENTO", "CONCLUIDO", "CANCELADO", "NO_SHOW"],
  EM_ANDAMENTO: ["CONCLUIDO", "CANCELADO"],
  CONCLUIDO: [],
  CANCELADO: [],
  // Falta marcada por engano (o dedo pegou o botão vizinho) tem volta: o
  // cliente apareceu, o horário volta a valer.
  NO_SHOW: ["CONFIRMADO"],
  // A reserva só é confirmada pelo pagamento (confirmarReservaPaga).
  AGUARDANDO_PAGAMENTO: ["CANCELADO"],
};

export type { ApptStatusName };

export async function transitionAppointment(
  id: number,
  next: ApptStatusName,
  opts: {
    /** Quem está fazendo: não recebe o aviso no celular da própria ação. */
    autorUserId?: number | null;
    /**
     * Cancelamento em lote (barbeiro desativado): a equipe não precisa
     * de um aviso por horário; o cliente de cada um continua sabendo.
     */
    semAvisoAEquipe?: boolean;
  } = {}
) {
  const current = await db.query.appointments.findFirst({
    where: eq(appointments.id, id),
  });
  if (!current) throw new BookingError("Agendamento não encontrado.");
  if (!ALLOWED[current.status]?.includes(next)) {
    // Com os nomes da tela ("Em andamento", "Faltou"), não os da tabela.
    const nome = (st: string) => (appointmentStatus[st]?.label ?? st).toLowerCase();
    throw new BookingError(
      `Esse horário está "${nome(current.status)}" e não pode passar para "${nome(next)}". Recarregue a página.`
    );
  }
  // Iniciar, concluir e marcar falta são coisas do dia. Pela visão de
  // semana do painel dava para "iniciar" o corte da terça que vem — que
  // virava um "em andamento" fantasma e travava o check-in de hoje — ou
  // "concluir" um serviço que não aconteceu, com comissão lançada.
  const diaDoHorario = utcToShopParts(current.startsAt).dateKey;
  if (
    (next === "EM_ANDAMENTO" || next === "CONCLUIDO" || next === "NO_SHOW") &&
    diaDoHorario > shopToday()
  ) {
    throw new BookingError(
      `Esse atendimento é de ${labelFullDate(diaDoHorario)}. Iniciar, concluir e marcar falta só no dia.`
    );
  }
  // Falta só depois do horário: às 9h, um toque errado no horário das 17h
  // liberava a vaga e o cliente chegava para um horário que não existia.
  if (next === "NO_SHOW" && current.startsAt.getTime() > Date.now()) {
    throw new BookingError("Só dá para marcar falta depois do horário marcado.");
  }

  // Desfazer falta devolve a cadeira ao cliente — mas a falta liberou o
  // horário, e um encaixe pode ter entrado no lugar. Sem esta conferência
  // ficavam dois atendimentos confirmados no mesmo horário do barbeiro.
  if (current.status === "NO_SHOW" && next === "CONFIRMADO") {
    // Falta de outro dia não volta: viraria um "confirmado" esquecido.
    if (diaDoHorario < shopToday()) {
      throw new BookingError(
        `Essa falta é de ${labelFullDate(diaDoHorario)}. Marque um novo horário para o cliente.`
      );
    }
    const ocupante = await db.query.appointments.findFirst({
      where: and(
        eq(appointments.barberId, current.barberId),
        ne(appointments.id, current.id),
        inArray(appointments.status, ["PENDENTE", "CONFIRMADO", "EM_ANDAMENTO"]),
        lt(appointments.startsAt, current.endsAt),
        gt(appointments.endsAt, current.startsAt)
      ),
    });
    if (ocupante) {
      const p = utcToShopParts(ocupante.startsAt);
      throw new BookingError(
        `Esse horário já foi dado a ${ocupante.clientName} (${minutesToHHMM(p.minutesOfDay)}). Marque um novo horário para o cliente.`
      );
    }
  }

  const patch: Partial<typeof appointments.$inferInsert> = { status: next };
  if (next === "EM_ANDAMENTO") patch.startedAt = new Date();
  if (next === "CONCLUIDO") patch.finishedAt = new Date();

  // Condicional ao estado lido: dois cliques concorrentes ("concluir" e
  // "cancelar") não podem passar os dois — o segundo encontra outro estado
  // e para aqui, sem comissão lançada em atendimento cancelado.
  const [res] = await db
    .update(appointments)
    .set(patch)
    .where(and(eq(appointments.id, id), eq(appointments.status, current.status)));
  if (res.affectedRows === 0) {
    throw new BookingError(
      "A situação desse atendimento acabou de mudar. Atualize a tela."
    );
  }
  const updated = (await db.query.appointments.findFirst({
    where: eq(appointments.id, id),
  }))!;

  // Efeitos colaterais do novo estado.
  if (next === "CONCLUIDO") {
    await recordCommission(updated.id);
  }
  // Cliente que chegou cedo e já foi atendido não recebe "seu horário é
  // daqui a pouco" depois.
  if (next === "EM_ANDAMENTO" || next === "CONCLUIDO") {
    await cancelPendingNotifications(updated.id, ["LEMBRETE_24H", "LEMBRETE_2H"]);
  }
  if (next === "CANCELADO" || next === "NO_SHOW") {
    await cancelPendingNotifications(updated.id);
    // Fatura de Pix/cartão ainda em aberto não fica cobrando um horário
    // que não vai acontecer. O que já foi pago o dono estorna no Asaas.
    await cancelarCobrancasDoAgendamento(updated.id);
    // Era do plano e o membro tinha usado extra no mês: o extra volta.
    if (next === "CANCELADO" && updated.clientUserId && !updated.extraCredit) {
      await devolverExtraDoMes(updated.clientUserId, utcToShopParts(updated.startsAt).dateKey);
    }
    // A vaga que abriu cobre o horário que tinha saído avulso.
    if (next === "CANCELADO" && updated.clientUserId) await recobrirPeloPlano(updated.clientUserId);
    if (next === "CANCELADO") {
      try {
        await queueNotification({
          kind: "AGENDAMENTO_CANCELADO",
          appointment: updated,
        });
      } catch (e) {
        console.error("Falha ao enfileirar cancelamento:", e);
      }
      const ctx = { autorUserId: opts.autorUserId };
      await Promise.all([
        opts.semAvisoAEquipe ? Promise.resolve() : avisarEquipe("cancelado", updated, ctx),
        avisarCliente("AGENDAMENTO_CANCELADO", updated, ctx),
      ]);
    }
  }

  return updated;
}


// ───────────────────── Desconto e venda extra ─────────────────────
//
// Na hora de cobrar, o barbeiro dá um desconto ou soma um produto
// (pomada, bebida…). Cada ajuste é uma linha sem serviço no atendimento:
// aparece na lista, entra no total, no Pix e na comissão.

export const PREFIXO_DESCONTO = "Desconto";

async function recalcularTotal(appointmentId: number) {
  const itens = await db
    .select({ priceCents: appointmentServices.priceCents })
    .from(appointmentServices)
    .where(eq(appointmentServices.appointmentId, appointmentId));
  const total = Math.max(0, itens.reduce((t, i) => t + i.priceCents, 0));
  const antes = await db.query.appointments.findFirst({ where: eq(appointments.id, appointmentId) });
  await db.update(appointments).set({ totalCents: total }).where(eq(appointments.id, appointmentId));
  // Já concluído: a comissão acompanha o valor novo.
  const com = await db.query.appointmentCommissions.findFirst({
    where: eq(appointmentCommissions.appointmentId, appointmentId),
  });
  if (com && !com.fromSubscription) {
    const split = splitCommission(total, com.barberPct);
    await db
      .update(appointmentCommissions)
      .set({ baseCents: split.baseCents, barberCents: split.barberCents, shopCents: split.shopCents })
      .where(eq(appointmentCommissions.id, com.id));
  }
  // A fatura em aberto cobraria o valor antigo: sai, e o Pix novo sai certo.
  if (antes && antes.totalCents !== total) await cancelarCobrancasDoAgendamento(appointmentId);
  return total;
}

async function podeAjustar(appointmentId: number) {
  const appt = await db.query.appointments.findFirst({ where: eq(appointments.id, appointmentId) });
  if (!appt) throw new BookingError("Agendamento não encontrado.");
  if (appt.kind !== "AVULSO") throw new BookingError("Horário do plano: não há valor para ajustar.");
  if (["CANCELADO", "NO_SHOW"].includes(appt.status)) throw new BookingError("Esse horário foi cancelado.");
  const pago = await db.query.payments.findFirst({
    where: and(eq(payments.appointmentId, appt.id), eq(payments.status, "PAGO")),
  });
  if (pago) throw new BookingError("Esse horário já está pago: não dá para mudar o valor.");
  return appt;
}

/** Soma uma venda extra ou dá um desconto. Devolve o total novo. */
export async function ajustarValorDoAtendimento(
  appointmentId: number,
  input: { tipo: "DESCONTO" | "EXTRA"; valorCents: number; descricao?: string | null }
) {
  const valor = Math.round(input.valorCents);
  if (!Number.isFinite(valor) || valor <= 0 || valor > 1_000_000) throw new BookingError("Digite um valor válido.");
  const appt = await podeAjustar(appointmentId);
  const desc = (input.descricao ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (input.tipo === "DESCONTO") {
    if (valor > appt.totalCents) throw new BookingError("O desconto passa do valor do atendimento.");
    await db.insert(appointmentServices).values({
      appointmentId,
      serviceId: null,
      name: desc ? `${PREFIXO_DESCONTO} · ${desc}` : PREFIXO_DESCONTO,
      priceCents: -valor,
      durationMin: 0,
    });
  } else {
    if (!desc) throw new BookingError("Diga o que foi vendido (ex.: pomada).");
    await db.insert(appointmentServices).values({
      appointmentId,
      serviceId: null,
      name: desc,
      priceCents: valor,
      durationMin: 0,
    });
  }
  return recalcularTotal(appointmentId);
}

/** Tira um desconto ou venda extra lançado por engano. */
export async function removerAjusteDoAtendimento(appointmentId: number, itemId: number) {
  await podeAjustar(appointmentId);
  const item = await db.query.appointmentServices.findFirst({
    where: and(
      eq(appointmentServices.id, itemId),
      eq(appointmentServices.appointmentId, appointmentId),
      isNull(appointmentServices.serviceId)
    ),
  });
  if (!item) throw new BookingError("Esse ajuste não existe mais.");
  await db.delete(appointmentServices).where(eq(appointmentServices.id, item.id));
  return recalcularTotal(appointmentId);
}

// ───────────────────── Reserva paga vira agendamento ─────────────────────

/**
 * O pagamento de uma reserva de outro dia caiu: se o horário continua
 * livre, ela vira agendamento de verdade (aparece na agenda e avisa a
 * equipe). Se alguém marcou o horário antes do pagamento, devolve
 * "ocupado" e quem chamou devolve o dinheiro.
 */
export async function confirmarReservaPaga(appointmentId: number): Promise<"confirmado" | "ocupado" | "nada"> {
  const appt = await db.query.appointments.findFirst({ where: eq(appointments.id, appointmentId) });
  if (!appt || appt.status !== "AGUARDANDO_PAGAMENTO") return "nada";
  const partes = utcToShopParts(appt.startsAt);
  const hora = `${String(partes.hour).padStart(2, "0")}:${String(partes.minute).padStart(2, "0")}`;

  // Bloqueio, almoço ou folga lançados depois da reserva também contam.
  const { slots, closed } = await getAvailability({
    dateKey: partes.dateKey,
    durationMin: appt.durationMin,
    barberId: appt.barberId,
    ignorarAntecedencia: true,
  });
  const vaga = !closed && slots.some((s) => s.time === hora && s.available && s.barberIds.includes(appt.barberId));

  const resultado = await db.transaction(async (tx) => {
    await tx
      .insert(bookingLocks)
      .values({ barberId: appt.barberId, dateKey: partes.dateKey })
      .onDuplicateKeyUpdate({ set: { dateKey: rawSql`${bookingLocks.dateKey}` } });
    await tx.execute(
      rawSql`SELECT 1 FROM booking_locks WHERE barber_id = ${appt.barberId} AND date_key = ${partes.dateKey} FOR UPDATE`
    );
    const [clash] = await tx
      .select({ id: appointments.id })
      .from(appointments)
      .where(
        and(
          eq(appointments.barberId, appt.barberId),
          inArray(appointments.status, ["PENDENTE", "CONFIRMADO", "EM_ANDAMENTO", "CONCLUIDO"]),
          lt(appointments.startsAt, appt.endsAt),
          gt(appointments.endsAt, appt.startsAt),
          ne(appointments.id, appt.id)
        )
      )
      .for("update");
    if (clash || !vaga) {
      await tx
        .update(appointments)
        .set({
          status: "CANCELADO",
          notes: [appt.notes, "Horário ocupado antes do pagamento: valor devolvido."].filter(Boolean).join(" · "),
        })
        .where(and(eq(appointments.id, appt.id), eq(appointments.status, "AGUARDANDO_PAGAMENTO")));
      return "ocupado" as const;
    }
    const [r] = await tx
      .update(appointments)
      .set({ status: "CONFIRMADO", payBy: null })
      .where(and(eq(appointments.id, appt.id), eq(appointments.status, "AGUARDANDO_PAGAMENTO")));
    return r.affectedRows === 1 ? ("confirmado" as const) : ("nada" as const);
  });

  if (resultado === "confirmado") {
    const novo = (await db.query.appointments.findFirst({ where: eq(appointments.id, appt.id) }))!;
    const barber = await db.query.barbers.findFirst({ where: eq(barbers.id, appt.barberId), columns: { shortName: true } });
    const ctx = { autorUserId: appt.clientUserId, barberName: barber?.shortName ?? "" };
    await Promise.all([avisarEquipe("criado", novo, ctx), avisarCliente("AGENDAMENTO_CRIADO", novo, ctx)]).catch((e) =>
      console.error("Aviso da reserva paga falhou:", e)
    );
  } else if (resultado === "ocupado") {
    await cancelPendingNotifications(appt.id).catch(() => {});
  }
  return resultado;
}

// ───────────────────── Corrigir um atendimento ─────────────────────

/**
 * Finalizou por engano (ou com o serviço errado): o atendimento volta a
 * "em andamento", a comissão lançada sai e é lançada de novo quando
 * finalizar outra vez. Só atendimentos dos últimos 7 dias.
 */
export async function reabrirAtendimento(id: number) {
  const appt = await db.query.appointments.findFirst({ where: eq(appointments.id, id) });
  if (!appt) throw new BookingError("Agendamento não encontrado.");
  if (appt.status !== "CONCLUIDO") throw new BookingError("Só dá para reabrir um atendimento finalizado.");
  const dia = utcToShopParts(appt.startsAt).dateKey;
  if (dia < addDaysKey(shopToday(), -7)) {
    throw new BookingError("Esse atendimento é de mais de 7 dias atrás: peça ao dono para corrigir.");
  }
  const [r] = await db
    .update(appointments)
    .set({ status: "EM_ANDAMENTO", finishedAt: null })
    .where(and(eq(appointments.id, id), eq(appointments.status, "CONCLUIDO")));
  if (r.affectedRows === 0) throw new BookingError("A situação desse atendimento acabou de mudar. Atualize a tela.");
  await db.delete(appointmentCommissions).where(eq(appointmentCommissions.appointmentId, id));
}

/**
 * Troca o barbeiro de um atendimento, no mesmo horário (pedido do Bryan: o
 * cliente chega e prefere outro barbeiro). Só enquanto não foi encerrado,
 * e só se o outro barbeiro estiver livre naquele horário.
 */
export async function trocarBarbeiroDoAtendimento(appointmentId: number, novoBarberId: number) {
  const appt = await db.query.appointments.findFirst({ where: eq(appointments.id, appointmentId) });
  if (!appt) throw new BookingError("Agendamento não encontrado.");
  if (!["PENDENTE", "CONFIRMADO", "EM_ANDAMENTO"].includes(appt.status)) {
    throw new BookingError("Esse atendimento já foi encerrado. Reabra antes de trocar o barbeiro.");
  }
  if (appt.barberId === novoBarberId) throw new BookingError("Esse atendimento já é desse barbeiro.");
  const barber = await db.query.barbers.findFirst({
    where: and(eq(barbers.id, novoBarberId), eq(barbers.active, true)),
  });
  if (!barber) throw new BookingError("Barbeiro indisponível.");
  const settings = await getSettings();
  const dateKey = utcToShopParts(appt.startsAt).dateKey;

  await db.transaction(async (tx) => {
    // A mesma trava (barbeiro, dia) do agendamento: ninguém marca nesse
    // horário com o barbeiro novo enquanto a troca acontece.
    await tx
      .insert(bookingLocks)
      .values({ barberId: novoBarberId, dateKey })
      .onDuplicateKeyUpdate({ set: { dateKey: rawSql`${bookingLocks.dateKey}` } });
    await tx.execute(
      rawSql`SELECT 1 FROM booking_locks WHERE barber_id = ${novoBarberId} AND date_key = ${dateKey} FOR UPDATE`
    );
    // Atendimento já finalizado não segura o barbeiro: ele está livre.
    const [clash] = await tx
      .select({ clientName: appointments.clientName, startsAt: appointments.startsAt })
      .from(appointments)
      .where(
        and(
          eq(appointments.barberId, novoBarberId),
          inArray(appointments.status, ["PENDENTE", "CONFIRMADO", "EM_ANDAMENTO"]),
          lt(appointments.startsAt, appt.endsAt),
          gt(appointments.endsAt, appt.startsAt)
        )
      )
      .limit(1)
      .for("update");
    if (clash) {
      const h = utcToShopParts(clash.startsAt).minutesOfDay;
      const hora = `${String(Math.floor(h / 60)).padStart(2, "0")}:${String(h % 60).padStart(2, "0")}`;
      throw new BookingError(
        `${barber.shortName} já tem cliente nesse horário (${clash.clientName.split(" ")[0]}, ${hora}). Finalize ou remarque o dele antes.`
      );
    }
    const [r] = await tx
      .update(appointments)
      .set({
        barberId: novoBarberId,
        // A divisão combinada é a do barbeiro que atende.
        barberPctSnapshot: barber.commissionPct ?? settings.defaultBarberPct,
      })
      .where(and(eq(appointments.id, appt.id), eq(appointments.status, appt.status), eq(appointments.barberId, appt.barberId)));
    if (r.affectedRows === 0) throw new BookingError("A situação desse atendimento acabou de mudar. Atualize a tela.");
  });
  return { barbeiro: barber.shortName };
}
