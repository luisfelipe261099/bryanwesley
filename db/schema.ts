// ───────────────────────────────────────────────────────────
// Esquema do banco — MySQL / TiDB (Drizzle mysql-core).
//
// A garantia contra reserva dupla NÃO é uma constraint aqui (MySQL não
// tem exclusion constraint): é a trava `booking_locks` + SELECT FOR UPDATE
// dentro da transação de agendamento (lib/appointments.ts).
// ───────────────────────────────────────────────────────────
import {
  mysqlTable,
  mysqlEnum,
  int,
  varchar,
  char,
  text,
  mediumtext,
  boolean,
  datetime,
  customType,
  json,
  uniqueIndex,
  index,
  primaryKey,
} from "drizzle-orm/mysql-core";
import { relations, sql } from "drizzle-orm";

/** Coluna JSON que devolve objeto mesmo quando o driver entrega string. */
function jsonCol<T>(name: string) {
  return customType<{ data: T; driverData: string | T }>({
    dataType: () => "json",
    toDriver: (value) => JSON.stringify(value),
    fromDriver: (value) =>
      typeof value === "string" ? (JSON.parse(value) as T) : (value as T),
  })(name);
}

/** datetime(3) em UTC; o driver está fixado em timezone "Z". */
const ts = (name: string) => datetime(name, { mode: "date", fsp: 3 });
const tsNow = (name: string) =>
  ts(name).notNull().default(sql`CURRENT_TIMESTAMP(3)`);

export const ROLES = ["ADMIN", "BARBER", "CLIENT"] as const;
export const APPT_STATUSES = [
  "PENDENTE",
  "CONFIRMADO",
  "EM_ANDAMENTO",
  "CONCLUIDO",
  "CANCELADO",
  "NO_SHOW",
  // Marcado pelo site para outro dia, ainda não pago: não ocupa a cadeira
  // nem aparece na agenda até o pagamento cair.
  "AGUARDANDO_PAGAMENTO",
] as const;
export const APPT_KINDS = ["AVULSO", "ASSINANTE"] as const;
export const SUB_STATUSES = ["ATIVA", "CANCELADA", "INADIMPLENTE"] as const;
export const SUB_CYCLES = ["MENSAL", "ANUAL"] as const;
export const NOTIF_STATUSES = ["PENDENTE", "ENVIADA", "ERRO", "CANCELADA"] as const;
// PUSH: aviso no celular pelo navegador (service worker), sem telefone.
export const NOTIF_CHANNELS = ["WHATSAPP", "SMS", "EMAIL", "PUSH"] as const;
export const NOTIF_KINDS = [
  "AGENDAMENTO_CRIADO",
  "LEMBRETE_24H",
  "LEMBRETE_2H",
  "AGENDAMENTO_CANCELADO",
  "AGENDAMENTO_REMARCADO",
  "ASSINATURA_RENOVADA",
  "ASSINATURA_FALHOU",
  // Resposta do auto-atendente a quem escreveu no WhatsApp da barbearia.
  "RESPOSTA_WHATSAPP",
] as const;

// ───────────────────────── Usuários ─────────────────────────

export const users = mysqlTable(
  "users",
  {
    id: int("id").autoincrement().primaryKey(),
    name: varchar("name", { length: 120 }).notNull(),
    // Telefone é o login do cliente; normalizado só com dígitos.
    phone: varchar("phone", { length: 20 }).notNull(),
    email: varchar("email", { length: 190 }),
    passwordHash: varchar("password_hash", { length: 100 }),
    role: mysqlEnum("role", ROLES).notNull().default("CLIENT"),
    active: boolean("active").notNull().default(true),
    // Força bruta: após 5 erros seguidos a conta trava por 15 minutos.
    failedLogins: int("failed_logins").notNull().default(0),
    lockedUntil: ts("locked_until"),
    // Sobe a cada troca/redefinição de senha: sessões antigas (cookie de
    // 30 dias) carregam a versão com que nasceram e deixam de valer.
    tokenVersion: int("token_version").notNull().default(0),
    // Tutoriais de primeiro acesso já percorridos ("admin", "barbeiro",
    // "cliente"). Nulo para quem nunca viu nenhum.
    tutoriais: jsonCol<string[]>("tutoriais"),
    // CPF (só dígitos): o Asaas não gera cobrança sem ele.
    cpf: varchar("cpf", { length: 11 }),
    // Cliente correspondente no Asaas, criado na primeira cobrança.
    asaasCustomerId: varchar("asaas_customer_id", { length: 40 }),
    // Atendimentos extras do plano liberados pelo admin (acumulado). O
    // saldo é isto menos os horários que já usaram um extra.
    extraVisits: int("extra_visits").notNull().default(0),
    createdAt: tsNow("created_at"),
  },
  (t) => ({
    phoneIdx: uniqueIndex("users_phone_idx").on(t.phone),
    emailIdx: uniqueIndex("users_email_idx").on(t.email),
  })
);

// ───────────────────────── Barbeiros ─────────────────────────

export const barbers = mysqlTable(
  "barbers",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    slug: varchar("slug", { length: 80 }).notNull(),
    shortName: varchar("short_name", { length: 60 }).notNull(),
    title: varchar("title", { length: 120 }).notNull(),
    rating: int("rating").notNull().default(50), // 50 = 5.0
    commissionPct: int("commission_pct").notNull().default(40),
    // Meta de comissão do mês, mostrada na barra do painel do barbeiro.
    monthlyGoalCents: int("monthly_goal_cents").notNull().default(700000),
    // Almoço (minutos do dia): bloqueado na agenda todo dia de trabalho.
    lunchStart: int("lunch_start"),
    lunchEnd: int("lunch_end"),
    active: boolean("active").notNull().default(true),
    sortOrder: int("sort_order").notNull().default(0),
  },
  (t) => ({ slugIdx: uniqueIndex("barbers_slug_idx").on(t.slug) })
);

// ───────────────────────── Serviços ─────────────────────────

export const services = mysqlTable(
  "services",
  {
    id: int("id").autoincrement().primaryKey(),
    slug: varchar("slug", { length: 80 }).notNull(),
    name: varchar("name", { length: 120 }).notNull(),
    description: varchar("description", { length: 255 }).notNull().default(""),
    priceCents: int("price_cents").notNull(),
    durationMin: int("duration_min").notNull(),
    tag: varchar("tag", { length: 40 }),
    active: boolean("active").notNull().default(true),
    sortOrder: int("sort_order").notNull().default(0),
  },
  (t) => ({ slugIdx: uniqueIndex("services_slug_idx").on(t.slug) })
);

/**
 * Preço por turno: o mesmo serviço pode custar diferente conforme o dia e
 * a hora (noite, sábado…). Fora de qualquer regra vale o preço do catálogo.
 * O preço é resolvido na hora de marcar e gravado no atendimento, então
 * mudar uma regra não mexe no que já foi combinado.
 */
export const servicePriceRules = mysqlTable(
  "service_price_rules",
  {
    id: int("id").autoincrement().primaryKey(),
    serviceId: int("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "cascade" }),
    /** Nome curto que aparece para o cliente, ex.: "Noite", "Sábado". */
    label: varchar("label", { length: 40 }).notNull().default(""),
    /** Dias da semana em que vale (0 = domingo … 6 = sábado). */
    weekdays: jsonCol<number[]>("weekdays").notNull(),
    /** Faixa de horário de início do atendimento: [startMin, endMin). */
    startMin: int("start_min").notNull(),
    endMin: int("end_min").notNull(),
    priceCents: int("price_cents").notNull(),
  },
  (t) => ({ serviceIdx: index("service_price_rules_service_idx").on(t.serviceId) })
);

// ───────────────────────── Planos ─────────────────────────

export const plans = mysqlTable(
  "plans",
  {
    id: int("id").autoincrement().primaryKey(),
    slug: varchar("slug", { length: 80 }).notNull(),
    name: varchar("name", { length: 120 }).notNull(),
    kicker: varchar("kicker", { length: 60 }).notNull().default(""),
    tagline: varchar("tagline", { length: 160 }).notNull().default(""),
    priceCents: int("price_cents").notNull(),
    annualPriceCents: int("annual_price_cents").notNull(),
    features: jsonCol<string[]>("features").notNull(),
    highlight: boolean("highlight").notNull().default(false),
    badge: varchar("badge", { length: 40 }),
    active: boolean("active").notNull().default(true),
    sortOrder: int("sort_order").notNull().default(0),
    /**
     * Atendimentos cobertos por mês (uma visita com corte e barba conta
     * uma vez). Vazio = sem limite. Passou do limite, sai avulso — a
     * menos que o membro tenha atendimentos extras liberados pelo admin.
     */
    monthlyLimit: int("monthly_limit"),
  },
  (t) => ({ slugIdx: uniqueIndex("plans_slug_idx").on(t.slug) })
);

// Quais serviços cada plano cobre (o assinante agenda sem pagar).
export const planServices = mysqlTable(
  "plan_services",
  {
    planId: int("plan_id")
      .notNull()
      .references(() => plans.id, { onDelete: "cascade" }),
    serviceId: int("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "cascade" }),
    /**
     * Quantas vezes por mês o plano cobre este serviço. Vazio = ilimitado.
     * Passou da cota, o serviço sai cobrado como avulso naquele mês — o
     * Silver promete "2 cortes por mês", e sem cota cobria todos.
     */
    monthlyQuota: int("monthly_quota"),
  },
  (t) => ({ pk: primaryKey({ columns: [t.planId, t.serviceId] }) })
);

// ───────────────────────── Assinaturas ─────────────────────────

export const subscriptions = mysqlTable(
  "subscriptions",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    planId: int("plan_id")
      .notNull()
      .references(() => plans.id),
    status: mysqlEnum("status", SUB_STATUSES).notNull().default("ATIVA"),
    cycle: mysqlEnum("cycle", SUB_CYCLES).notNull().default("MENSAL"),
    startedAt: tsNow("started_at"),
    renewsAt: ts("renews_at").notNull(),
    canceledAt: ts("canceled_at"),
    // Cartão recorrente: a assinatura no Asaas que cobra o cartão sozinha.
    asaasSubscriptionId: varchar("asaas_subscription_id", { length: 40 }),
    // Como cobrar a mensalidade sozinho: PIX (padrão) ou CARTAO.
    billingPref: varchar("billing_pref", { length: 10 }).$type<"PIX" | "CARTAO">(),
  },
  (t) => ({ userIdx: index("subscriptions_user_idx").on(t.userId) })
);

// ───────────────────────── Agendamentos ─────────────────────────

export const appointments = mysqlTable(
  "appointments",
  {
    id: int("id").autoincrement().primaryKey(),
    code: varchar("code", { length: 8 }).notNull(), // código curto p/ o cliente
    // Cliente pode não ter conta (agendamento avulso "sem cadastro").
    clientUserId: int("client_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    clientName: varchar("client_name", { length: 120 }).notNull(),
    clientPhone: varchar("client_phone", { length: 20 }).notNull(),
    barberId: int("barber_id")
      .notNull()
      .references(() => barbers.id),
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at").notNull(),
    durationMin: int("duration_min").notNull(),
    totalCents: int("total_cents").notNull().default(0),
    status: mysqlEnum("status", APPT_STATUSES).notNull().default("CONFIRMADO"),
    kind: mysqlEnum("kind", APPT_KINDS).notNull().default("AVULSO"),
    subscriptionId: int("subscription_id").references(() => subscriptions.id, {
      onDelete: "set null",
    }),
    notes: text("notes"),
    // Token do QR que o cliente apresenta para o barbeiro validar a chegada.
    checkinToken: varchar("checkin_token", { length: 40 }),
    // Como o cliente escolheu pagar: PIX/CARTAO pelo Asaas ou BALCAO
    // (dinheiro ou maquininha na hora). Null: plano cobre ou horário antigo.
    paymentMethod: varchar("payment_method", { length: 10 }).$type<FormaPagamento>(),
    // Coberto por um atendimento extra (o limite do mês do plano já tinha
    // acabado). Cancelado, o extra volta para o saldo sozinho.
    extraCredit: boolean("extra_credit").notNull().default(false),
    checkedInAt: ts("checked_in_at"),
    // Agendado pelo site para outro dia: sem pagamento até aqui, o horário
    // é liberado (para hoje, pode pagar na barbearia e fica null).
    payBy: ts("pay_by"),
    // Horário fixo que gerou este agendamento (null para avulso). Com o
    // vínculo, uma ocorrência cancelada continua cancelada: a próxima
    // materialização vê que a data já foi tratada e não a recria.
    recurringSlotId: int("recurring_slot_id"),
    // Percentual do barbeiro congelado no momento do atendimento.
    barberPctSnapshot: int("barber_pct_snapshot"),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    createdAt: tsNow("created_at"),
  },
  (t) => ({
    codeIdx: uniqueIndex("appointments_code_unique").on(t.code),
    tokenIdx: uniqueIndex("appointments_checkin_token_idx").on(t.checkinToken),
    barberStartIdx: index("appointments_barber_start_idx").on(t.barberId, t.startsAt),
    // Só a data: o painel do dono e os relatórios varrem por período sem
    // filtrar barbeiro, e o índice composto não serve para isso.
    startIdx: index("appointments_start_idx").on(t.startsAt),
    // A varredura do horário fixo procura por este vínculo.
    recurringIdx: index("appointments_recurring_idx").on(t.recurringSlotId),
    clientIdx: index("appointments_client_idx").on(t.clientUserId),
    phoneIdx: index("appointments_phone_idx").on(t.clientPhone),
  })
);

// Snapshot dos serviços no momento do agendamento — preço não muda
// retroativamente se o admin reajustar a tabela depois.
export const appointmentServices = mysqlTable("appointment_services", {
  id: int("id").autoincrement().primaryKey(),
  appointmentId: int("appointment_id")
    .notNull()
    .references(() => appointments.id, { onDelete: "cascade" }),
  serviceId: int("service_id").references(() => services.id, {
    onDelete: "set null",
  }),
  name: varchar("name", { length: 120 }).notNull(),
  priceCents: int("price_cents").notNull(),
  durationMin: int("duration_min").notNull(),
});

// ───────────────────────── Bloqueios de agenda ─────────────────────────

// barberId nulo = bloqueio da barbearia inteira (feriado, folga coletiva).
export const scheduleBlocks = mysqlTable(
  "schedule_blocks",
  {
    id: int("id").autoincrement().primaryKey(),
    barberId: int("barber_id").references(() => barbers.id, {
      onDelete: "cascade",
    }),
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at").notNull(),
    reason: varchar("reason", { length: 160 }),
    createdAt: tsNow("created_at"),
  },
  (t) => ({ rangeIdx: index("schedule_blocks_range_idx").on(t.startsAt) })
);

// ───────────────────────── Jornada por barbeiro ─────────────────────────

// Cada barbeiro pode ter a própria agenda semanal. Sem linhas aqui,
// vale o horário geral da loja em `settings`.
export const barberHours = mysqlTable(
  "barber_hours",
  {
    id: int("id").autoincrement().primaryKey(),
    barberId: int("barber_id")
      .notNull()
      .references(() => barbers.id, { onDelete: "cascade" }),
    weekday: int("weekday").notNull(), // 0 = domingo
    openMinute: int("open_minute").notNull(),
    closeMinute: int("close_minute").notNull(),
  },
  (t) => ({
    barberWeekdayIdx: uniqueIndex("barber_hours_barber_weekday_idx").on(
      t.barberId,
      t.weekday
    ),
  })
);

// ───────────────────────── Comissões ─────────────────────────

// Faixas de comissão: quando o barbeiro passa de `minRevenueCents` no mês,
// o percentual dele sobe. barberId nulo = regra vale para todos.
export const commissionTiers = mysqlTable("commission_tiers", {
  id: int("id").autoincrement().primaryKey(),
  barberId: int("barber_id").references(() => barbers.id, {
    onDelete: "cascade",
  }),
  minRevenueCents: int("min_revenue_cents").notNull().default(0),
  barberPct: int("barber_pct").notNull(),
  label: varchar("label", { length: 60 }),
});

// Pagamento da comissão ao barbeiro (o "acerto" do fim do mês). O saldo
// a pagar é a soma das comissões menos a soma destes pagamentos.
export const barberPayouts = mysqlTable(
  "barber_payouts",
  {
    id: int("id").autoincrement().primaryKey(),
    barberId: int("barber_id")
      .notNull()
      .references(() => barbers.id, { onDelete: "cascade" }),
    amountCents: int("amount_cents").notNull(),
    // PAGAMENTO: pago direto. GUARDAR: saiu do "a receber" e ficou no
    // cofrinho do barbeiro, na barbearia. RETIRAR: pago do cofrinho.
    tipo: mysqlEnum("tipo", ["PAGAMENTO", "GUARDAR", "RETIRAR"]).notNull().default("PAGAMENTO"),
    note: varchar("note", { length: 160 }),
    // Mês a que o lançamento se refere (AAAA-MM), no calendário da loja.
    referencia: char("referencia", { length: 7 }),
    paidAt: tsNow("paid_at"),
    createdBy: int("created_by"),
  },
  (t) => ({ barberIdx: index("barber_payouts_barber_idx").on(t.barberId) })
);

// Razão de comissão por atendimento. Como o cliente pode passar por
// barbeiros diferentes, a divisão é gravada atendimento a atendimento.
export const appointmentCommissions = mysqlTable(
  "appointment_commissions",
  {
    id: int("id").autoincrement().primaryKey(),
    appointmentId: int("appointment_id")
      .notNull()
      .references(() => appointments.id, { onDelete: "cascade" }),
    barberId: int("barber_id")
      .notNull()
      .references(() => barbers.id, { onDelete: "cascade" }),
    // Base de cálculo: valor do avulso ou o rateio da assinatura.
    baseCents: int("base_cents").notNull(),
    barberPct: int("barber_pct").notNull(),
    barberCents: int("barber_cents").notNull(),
    shopCents: int("shop_cents").notNull(),
    fromSubscription: boolean("from_subscription").notNull().default(false),
    createdAt: tsNow("created_at"),
  },
  (t) => ({
    apptIdx: uniqueIndex("appointment_commissions_appt_idx").on(t.appointmentId),
    barberIdx: index("appointment_commissions_barber_idx").on(t.barberId),
  })
);

// ───────────────────────── Horário fixo ─────────────────────────

// O assinante reserva o mesmo dia/hora toda semana ou todo mês.
// Ter o fixo não impede agendar horários avulsos além dele.
export const recurringSlots = mysqlTable(
  "recurring_slots",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    barberId: int("barber_id")
      .notNull()
      .references(() => barbers.id, { onDelete: "cascade" }),
    // "SEMANAL" usa weekday; "MENSAL" usa dayOfMonth.
    frequency: varchar("frequency", { length: 10 }).notNull().default("SEMANAL"),
    weekday: int("weekday"),
    dayOfMonth: int("day_of_month"),
    minutesOfDay: int("minutes_of_day").notNull(),
    serviceIds: jsonCol<number[]>("service_ids").notNull(),
    active: boolean("active").notNull().default(true),
    startsOn: varchar("starts_on", { length: 10 }).notNull(), // YYYY-MM-DD
    endsOn: varchar("ends_on", { length: 10 }),
    createdAt: tsNow("created_at"),
  },
  (t) => ({ userIdx: index("recurring_slots_user_idx").on(t.userId) })
);

// ───────────────────────── Notificações ─────────────────────────

// Caixa de saída: a aplicação só enfileira; quem entrega é o worker.
// "Esqueci minha senha": código mandado no WhatsApp (só o hash).
export const passwordResets = mysqlTable("password_resets", {
  id: int("id").autoincrement().primaryKey(),
  userId: int("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  codeHash: varchar("code_hash", { length: 100 }).notNull(),
  expiresAt: ts("expires_at").notNull(),
  attempts: int("attempts").notNull().default(0),
  usedAt: ts("used_at"),
  createdAt: tsNow("created_at"),
});

export const notifications = mysqlTable(
  "notifications",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id").references(() => users.id, { onDelete: "cascade" }),
    appointmentId: int("appointment_id").references(() => appointments.id, {
      onDelete: "cascade",
    }),
    phone: varchar("phone", { length: 20 }).notNull(),
    kind: mysqlEnum("kind", NOTIF_KINDS).notNull(),
    channel: mysqlEnum("channel", NOTIF_CHANNELS).notNull().default("WHATSAPP"),
    body: text("body").notNull(),
    status: mysqlEnum("status", NOTIF_STATUSES).notNull().default("PENDENTE"),
    scheduledFor: tsNow("scheduled_for"),
    sentAt: ts("sent_at"),
    attempts: int("attempts").notNull().default(0),
    error: varchar("error", { length: 500 }),
    createdAt: tsNow("created_at"),
  },
  (t) => ({
    pendingIdx: index("notifications_pending_idx").on(t.status, t.scheduledFor),
  })
);

// ───────────────────────── Trava de reserva ─────────────────────────

// Uma linha por (barbeiro, dia). A transação de agendamento faz
// SELECT ... FOR UPDATE nela antes de conferir o horário, serializando
// as reservas daquele barbeiro naquele dia. Em MySQL/TiDB é a garantia
// contra reserva dupla.
export const bookingLocks = mysqlTable(
  "booking_locks",
  {
    barberId: int("barber_id")
      .notNull()
      .references(() => barbers.id, { onDelete: "cascade" }),
    dateKey: varchar("date_key", { length: 10 }).notNull(), // YYYY-MM-DD na loja
  },
  (t) => ({ pk: primaryKey({ columns: [t.barberId, t.dateKey] }) })
);

// ───────────────────────── Configurações ─────────────────────────

// Linha única (id = 1) com as regras da operação. A aplicação sempre lê
// e grava o id 1 — sem CHECK, que o TiDB não garante em todas as versões.
export const settings = mysqlTable("settings", {
  id: int("id").primaryKey().default(1),
  acceptingBookings: boolean("accepting_bookings").notNull().default(true),
  minAdvanceHours: int("min_advance_hours").notNull().default(2),
  slotMinutes: int("slot_minutes").notNull().default(30),
  openMinute: int("open_minute").notNull().default(9 * 60), // 09:00
  closeMinute: int("close_minute").notNull().default(20 * 60), // 20:00
  closedWeekdays: jsonCol<number[]>("closed_weekdays").notNull(),
  maxAdvanceDays: int("max_advance_days").notNull().default(60),
    // Mensalista não corta pelo plano à noite: a partir deste minuto do
    // dia o plano não cobre (sai avulso). Null = sem restrição.
    memberNightFrom: int("member_night_from").default(18 * 60),
    // Gera sozinho a cobrança (Pix) da mensalidade antes de vencer.
    autoCharge: boolean("auto_charge").notNull().default(true),
    // Desconto (%) do mensalista no avulso depois que os atendimentos do
    // mês do plano acabaram (a 5ª semana). 0 = preço normal.
    memberExtraDiscountPct: int("member_extra_discount_pct").notNull().default(0),
  // Divisão padrão: metade do barbeiro, metade da barbearia.
  defaultBarberPct: int("default_barber_pct").notNull().default(50),
  // Base de comissão no atendimento de assinante: preço de tabela do
  // serviço entregue ("PRECO_TABELA") ou rateio da mensalidade ("RATEIO").
  subscriptionCommissionBase: varchar("subscription_commission_base", { length: 20 })
    .notNull()
    .default("PRECO_TABELA"),
  // Identidade da barbearia — editável no painel, sem mexer no código.
  shopName: varchar("shop_name", { length: 120 })
    .notNull()
    .default("Bryan Wesley Barbearia"),
  shopUnit: varchar("shop_unit", { length: 80 }).notNull().default("Unidade Cajuru"),
  shopPhone: varchar("shop_phone", { length: 20 }).notNull().default(""),
  shopAddress: varchar("shop_address", { length: 200 }).notNull().default(""),
  shopInstagram: varchar("shop_instagram", { length: 80 }).notNull().default(""),
  shopHoursLabel: varchar("shop_hours_label", { length: 80 })
    .notNull()
    .default("Ter — Sáb · 09h às 20h"),
  // Última vez que a fila de notificações foi varrida. Serve de trava
  // (compare-and-swap) para o heartbeat do painel não rodar em duplicidade
  // e de indicador no /admin/notificacoes.
  lastDispatchAt: ts("last_dispatch_at"),
});

// ───────────────────────── Pagamentos ─────────────────────────

export const PAYMENT_STATUSES = ["PENDENTE", "PAGO", "EXPIRADO", "CANCELADO"] as const;
export const FORMAS_PAGAMENTO = ["PIX", "CARTAO", "BALCAO"] as const;
export type FormaPagamento = (typeof FORMAS_PAGAMENTO)[number];
export const PAYMENT_KINDS = ["ASSINATURA", "AVULSO"] as const;

// Cobrança gerada para o cliente (fatura do Asaas). O webhook dá baixa
// e a reconferência via payment_check evita confiar só no callback.
export const payments = mysqlTable(
  "payments",
  {
    id: int("id").autoincrement().primaryKey(),
    orderNsu: varchar("order_nsu", { length: 40 }).notNull(),
    userId: int("user_id").references(() => users.id, { onDelete: "set null" }),
    subscriptionId: int("subscription_id").references(() => subscriptions.id, {
      onDelete: "set null",
    }),
    appointmentId: int("appointment_id").references(() => appointments.id, {
      onDelete: "set null",
    }),
    kind: mysqlEnum("kind", PAYMENT_KINDS).notNull(),
    // O que foi cobrado, congelado na hora da cobrança: entre gerar o link e
    // o pagamento cair, o plano ou o ciclo da assinatura podem mudar, e a
    // baixa tem que aplicar o que o cliente pagou, não o que está lá agora.
    cycle: varchar("cycle", { length: 10 }),
    planId: int("plan_id"),
    amountCents: int("amount_cents").notNull(),
    description: varchar("description", { length: 160 }).notNull(),
    status: mysqlEnum("status", PAYMENT_STATUSES).notNull().default("PENDENTE"),
    provider: varchar("provider", { length: 30 }).notNull().default("asaas"),
    checkoutUrl: varchar("checkout_url", { length: 500 }),
    transactionNsu: varchar("transaction_nsu", { length: 60 }),
    slug: varchar("slug", { length: 60 }),
    receiptUrl: varchar("receipt_url", { length: 500 }),
    paidAt: ts("paid_at"),
    createdAt: tsNow("created_at"),
  },
  (t) => ({
    nsuIdx: uniqueIndex("payments_order_nsu_idx").on(t.orderNsu),
    userIdx: index("payments_user_idx").on(t.userId),
  })
);

// ───────────────────────── Solicitações de plano ─────────────────────────

export const REQUEST_STATUSES = ["ABERTA", "ATENDIDA", "RECUSADA"] as const;

// O cliente pede um plano pelo site; o admin ativa (ou o pagamento ativa).
export const planRequests = mysqlTable(
  "plan_requests",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    planId: int("plan_id")
      .notNull()
      .references(() => plans.id, { onDelete: "cascade" }),
    cycle: mysqlEnum("cycle", SUB_CYCLES).notNull().default("MENSAL"),
    status: mysqlEnum("status", REQUEST_STATUSES).notNull().default("ABERTA"),
    note: varchar("note", { length: 300 }),
    createdAt: tsNow("created_at"),
  },
  (t) => ({ userIdx: index("plan_requests_user_idx").on(t.userId) })
);

// Freio simples por origem, para o que é aberto ao público (a agenda).
// Uma linha por chave ("agendar:<ip>"), com a janela corrente.
export const rateLimits = mysqlTable("rate_limits", {
  chave: varchar("chave", { length: 80 }).notNull().primaryKey(),
  hits: int("hits").notNull().default(0),
  windowStart: tsNow("window_start"),
});

// Onde cada conversa do WhatsApp parou.
//
// O cliente escolhe serviço, dia e hora em mensagens separadas — entre
// uma e outra, é isto que lembra o que ele já respondeu. Uma linha por
// telefone; some sozinha depois de meia hora parada.
export const whatsappSessions = mysqlTable("whatsapp_sessions", {
  phone: varchar("phone", { length: 20 }).notNull().primaryKey(),
  etapa: varchar("etapa", { length: 20 }).notNull().default("menu"),
  dados: json("dados").$type<{
    serviceIds?: number[];
    dateKey?: string;
    time?: string;
    nome?: string;
    /** Deslocamento da lista de horários, para "ver mais". */
    offset?: number;
  }>(),
  /**
   * As opções da última pergunta, na ordem em que foram numeradas. É o
   * que transforma um "2" digitado na escolha certa — no WAHA não existe
   * botão, só texto.
   */
  opcoes: json("opcoes").$type<{ id: string; titulo: string }[]>(),
  /** Alguém da barbearia respondeu pelo celular: o atendente fica quieto até aqui. */
  pausadoAte: ts("pausado_ate"),
  updatedAt: tsNow("updated_at"),
});

/**
 * A ponte do WhatsApp: o programa que roda ao lado do WAHA no servidor
 * da barbearia e só faz conexões DE SAÍDA para o site — sem domínio, sem
 * porta aberta, sem variável na Vercel. Uma linha só (id = 1).
 */
export const whatsappPonte = mysqlTable("whatsapp_ponte", {
  id: int("id").notNull().default(1).primaryKey(),
  /** Código de instalação (sha256), de uso único e com prazo. */
  codigoHash: varchar("codigo_hash", { length: 64 }),
  codigoExpira: ts("codigo_expira"),
  /** sha256 do segredo que o servidor usa em cada chamada. */
  segredoHash: varchar("segredo_hash", { length: 64 }),
  pareadaEm: ts("pareada_em"),
  /** Último sinal do servidor. */
  vistoEm: ts("visto_em"),
  /** Situação da sessão no WAHA (WORKING, SCAN_QR_CODE…). */
  status: varchar("status", { length: 40 }),
  numero: varchar("numero", { length: 20 }),
  nome: varchar("nome", { length: 120 }),
  /** O QR code como data URL, só enquanto espera o pareamento. */
  qr: mediumtext("qr"),
  /** Código de pareamento por número, pedido pelo painel. */
  codigoWhatsapp: varchar("codigo_whatsapp", { length: 40 }),
  /** Ordens do painel esperando o servidor buscar. */
  comandos: json("comandos").$type<ComandoPonte[]>(),
  /** Painel aberto: o servidor pergunta mais rápido até aqui. */
  painelAte: ts("painel_ate"),
  versao: varchar("versao", { length: 40 }),
});

export type ComandoPonte =
  | { tipo: "conectar" }
  | { tipo: "codigo"; fone: string }
  | { tipo: "sair" };

// ───────────────────────── Avisos no celular (push) ─────────────────────────

/**
 * Cada aparelho em que alguém ligou os avisos. O endereço (endpoint) é
 * dado pelo navegador e identifica o aparelho; vai com hash porque é
 * comprido demais para índice único. Uma pessoa pode ter vários
 * (celular e computador); a conta apagada leva os aparelhos junto.
 */
export const pushSubscriptions = mysqlTable(
  "push_subscriptions",
  {
    id: int("id").autoincrement().primaryKey(),
    userId: int("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpointHash: char("endpoint_hash", { length: 64 }).notNull(),
    endpoint: text("endpoint").notNull(),
    /** Chaves públicas do navegador para cifrar o aviso (RFC 8291). */
    p256dh: varchar("p256dh", { length: 200 }).notNull(),
    auth: varchar("auth", { length: 100 }).notNull(),
    /** User-Agent resumido, para a pessoa reconhecer o aparelho na lista. */
    aparelho: varchar("aparelho", { length: 200 }),
    /** Falhas seguidas de entrega; zera ao entregar. */
    falhas: int("falhas").notNull().default(0),
    usadoEm: ts("usado_em"),
    createdAt: tsNow("created_at"),
  },
  (t) => ({
    endpointIdx: uniqueIndex("push_subscriptions_endpoint_idx").on(t.endpointHash),
    userIdx: index("push_subscriptions_user_idx").on(t.userId),
  })
);

/**
 * As chaves VAPID que identificam o site perante o serviço de push de
 * cada navegador. Geradas na primeira vez e guardadas aqui (linha única,
 * id = 1), para não exigir mais uma variável na Vercel. Trocá-las
 * invalida todos os aparelhos inscritos — por isso ficam no banco e não
 * na memória de uma instância.
 */
export const pushVapid = mysqlTable("push_vapid", {
  id: int("id").notNull().default(1).primaryKey(),
  publicKey: varchar("public_key", { length: 120 }).notNull(),
  privateKey: varchar("private_key", { length: 80 }).notNull(),
  createdAt: tsNow("created_at"),
});

// ───────────────────────── Relações ─────────────────────────

export const usersRelations = relations(users, ({ one, many }) => ({
  barber: one(barbers, { fields: [users.id], references: [barbers.userId] }),
  subscriptions: many(subscriptions),
  appointments: many(appointments),
}));

export const barbersRelations = relations(barbers, ({ one, many }) => ({
  user: one(users, { fields: [barbers.userId], references: [users.id] }),
  appointments: many(appointments),
}));

export const plansRelations = relations(plans, ({ many }) => ({
  planServices: many(planServices),
  subscriptions: many(subscriptions),
}));

export const planServicesRelations = relations(planServices, ({ one }) => ({
  plan: one(plans, { fields: [planServices.planId], references: [plans.id] }),
  service: one(services, {
    fields: [planServices.serviceId],
    references: [services.id],
  }),
}));

export const subscriptionsRelations = relations(subscriptions, ({ one }) => ({
  user: one(users, { fields: [subscriptions.userId], references: [users.id] }),
  plan: one(plans, { fields: [subscriptions.planId], references: [plans.id] }),
}));

export const appointmentsRelations = relations(appointments, ({ one, many }) => ({
  barber: one(barbers, {
    fields: [appointments.barberId],
    references: [barbers.id],
  }),
  client: one(users, {
    fields: [appointments.clientUserId],
    references: [users.id],
  }),
  items: many(appointmentServices),
}));

export const appointmentServicesRelations = relations(
  appointmentServices,
  ({ one }) => ({
    appointment: one(appointments, {
      fields: [appointmentServices.appointmentId],
      references: [appointments.id],
    }),
    service: one(services, {
      fields: [appointmentServices.serviceId],
      references: [services.id],
    }),
  })
);

export type User = typeof users.$inferSelect;
export type Barber = typeof barbers.$inferSelect;
export type Service = typeof services.$inferSelect;
export type ServicePriceRule = typeof servicePriceRules.$inferSelect;
export type Plan = typeof plans.$inferSelect;
export type Appointment = typeof appointments.$inferSelect;
export type Subscription = typeof subscriptions.$inferSelect;
export type Settings = typeof settings.$inferSelect;
export type BarberHours = typeof barberHours.$inferSelect;
export type RecurringSlot = typeof recurringSlots.$inferSelect;
export type Notification = typeof notifications.$inferSelect;
export type AppointmentCommission = typeof appointmentCommissions.$inferSelect;
export type CommissionTier = typeof commissionTiers.$inferSelect;
export type Payment = typeof payments.$inferSelect;
export type PlanRequest = typeof planRequests.$inferSelect;
export type ApptStatus = Appointment["status"];
