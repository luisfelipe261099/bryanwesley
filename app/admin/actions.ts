"use server";

import { revalidatePath } from "next/cache";
import { asc, and, eq, gt, inArray, like, lt, ne, sql as rawSql } from "drizzle-orm";
import { z } from "@/lib/zod-pt";
import { db } from "@/db/client";
import {
  appointments,
  payments,
  notifications,
  barberPayouts,
  barbers,
  commissionTiers,
  planRequests,
  planServices,
  plans,
  recurringSlots,
  scheduleBlocks,
  services,
  servicePriceRules,
  settings as settingsTable,
  subscriptions,
  users,
} from "@/db/schema";
import { cookies } from "next/headers";
import { requireRole } from "@/lib/auth";
import {
  SESSION_COOKIE,
  signSession,
  sessionCookieOptions,
} from "@/lib/auth/session";
import { cancelFutureOccurrences, desligarFixosDe } from "@/lib/recurring";
import { isNextControlFlow, dbErrorMessage, dbErrorCode } from "@/lib/errors";
import { hashPassword } from "@/lib/auth/password";
import {
  createBooking,
  transitionAppointment,
  rescheduleBooking,
  updateAppointmentServices,
  BookingError,
} from "@/lib/appointments";
import {
  retryNotification,
  pendingNotifications,
  markSent,
  markFailed,
  discardNotification as discardNotificationRow,
} from "@/lib/notifications";
import { sendWhatsapp, isWhatsappConfigured } from "@/lib/providers/whatsapp";
import { claimDispatchSlot, runDispatch, despacharPush } from "@/lib/dispatch";
import { cancelarCobrancasDoAgendamento, cancelarCobrancasDoPlano, chargeSubscription, encerrarCartaoRecorrente } from "@/lib/payments";
import { cpfValido, soDigitosCpf } from "@/lib/cpf";
import { shopTimeToUtc, parseDateKey, utcToShopParts } from "@/lib/time";
import { normalizePhone, isValidPhone, nextPlaceholderPhone, isPlaceholderPhone } from "@/lib/phone";
import { planClientImport, chaveNome } from "@/lib/import";
import { nextRenewal } from "@/lib/subscriptions";
import { avisarPlanoAtivado } from "@/lib/avisos";
import { whatsappEnviando } from "@/lib/whatsapp-status";
import { formatBRL } from "@/lib/money";
import { publicBaseUrl } from "@/lib/qr";
import { gerarLinkDeSenha } from "@/lib/senha-link";
import { normalizarEmail } from "@/lib/email";
import { wahaConfigurado, wahaConectar, wahaCodigoDePareamento } from "@/lib/providers/waha";
import { retomarAtendente } from "@/lib/whatsapp-bot";
import {
  pontePareada,
  painelAberto,
  novoCodigoDeInstalacao,
  enviarComando,
  desligarPonte,
} from "@/lib/ponte";

export type Result = { ok: true; message?: string } | { ok: false; error: string };

async function admin() {
  return requireRole(["ADMIN"]);
}

function done(message?: string): Result {
  for (const p of [
    "/admin",
    "/admin/agenda",
    "/admin/ajustes",
    "/admin/equipe",
    "/admin/catalogo",
    "/admin/clientes",
    "/admin/notificacoes",
    "/admin/relatorios",
    "/barbeiro",
    "/cliente",
    "/agendar",
    "/",
    "/planos",
  ]) {
    revalidatePath(p);
  }
  return { ok: true, message };
}

function fail(e: unknown): Result {
  // redirect()/notFound() do Next viajam como exceção. Engolir aqui faria a
  // sessão expirada virar "não foi possível concluir" em vez de ir ao login.
  if (isNextControlFlow(e)) throw e;
  if (e instanceof BookingError) return { ok: false, error: e.message };
  if (e instanceof z.ZodError) return { ok: false, error: e.issues[0].message };
  if (dbErrorCode(e) === "ER_DUP_ENTRY") {
    return { ok: false, error: "Já existe um cadastro com esses dados (nome, e-mail ou telefone repetido)." };
  }
  console.error(e);
  return { ok: false, error: "Não foi possível concluir a ação." };
}

/**
 * Slug livre para um serviço ou plano novo. Criar "Corte" de novo (o slug
 * "corte" já é do serviço do seed, mesmo renomeado) batia no índice único
 * e o dono via só "Não foi possível concluir a ação".
 */
async function slugLivre(tabela: "services" | "plans", base: string) {
  const alvo = tabela === "services" ? services : plans;
  const existentes = await db
    .select({ slug: alvo.slug })
    .from(alvo)
    .where(like(alvo.slug, `${base}%`));
  const usados = new Set(existentes.map((e) => e.slug));
  if (!usados.has(base)) return base;
  for (let i = 2; i < 500; i++) {
    if (!usados.has(`${base}-${i}`)) return `${base}-${i}`;
  }
  return `${base}-${Date.now().toString(36)}`;
}

// ───────────────────────── Configurações da agenda ─────────────────────────

const settingsSchema = z.object({
  acceptingBookings: z.boolean(),
  minAdvanceHours: z.number({ message: "Informe a antecedência mínima (em horas)." }).int().min(0, "Antecedência mínima: de 0 a 72 horas.").max(72, "Antecedência mínima: de 0 a 72 horas."),
  slotMinutes: z.number({ message: "Informe o intervalo da grade." }).int().min(10, "A grade vai de 10 a 120 minutos.").max(120, "A grade vai de 10 a 120 minutos."),
  openMinute: z.number({ message: "Informe o horário de abertura." }).int().min(0).max(1439),
  closeMinute: z.number({ message: "Informe o horário de fechamento." }).int().min(1).max(1440),
  closedWeekdays: z.array(z.number().int().min(0).max(6)),
  maxAdvanceDays: z.number({ message: "Informe até quantos dias à frente o cliente marca." }).int().min(1, "A janela vai de 1 a 365 dias.").max(365, "A janela vai de 1 a 365 dias."),
  defaultBarberPct: z.number({ message: "Informe a comissão sugerida." }).int().min(0, "Comissão de 0 a 100%.").max(100, "Comissão de 0 a 100%."),
  memberNightFrom: z.number().int().min(0).max(1440).nullable().optional(),
  autoCharge: z.boolean().optional(),
  subscriptionCommissionBase: z.enum(["RATEIO", "PRECO_TABELA"]).optional(),
  memberExtraDiscountPct: z.number({ message: "Informe o desconto (%)." }).int().min(0, "Desconto de 0 a 100%.").max(100, "Desconto de 0 a 100%.").optional(),
});

/**
 * Horários já marcados (de hoje em diante) que caem fora de uma jornada
 * nova. Mudar a folga, a jornada ou o horário da loja não mexe em quem já
 * estava marcado — o dono precisa saber para remarcar ou avisar.
 */
async function marcadosFora(
  barberId: number | null,
  fora: (weekday: number, inicio: number, fim: number) => boolean
) {
  const futuros = await db
    .select({ startsAt: appointments.startsAt, durationMin: appointments.durationMin })
    .from(appointments)
    .where(
      and(
        inArray(appointments.status, ["PENDENTE", "CONFIRMADO"]),
        gt(appointments.startsAt, new Date()),
        barberId ? eq(appointments.barberId, barberId) : undefined
      )
    );
  return futuros.filter((a) => {
    const p = utcToShopParts(a.startsAt);
    return fora(p.weekday, p.minutesOfDay, p.minutesOfDay + a.durationMin);
  }).length;
}

const avisoFora = (n: number) =>
  n > 0
    ? ` Atenção: ${n} atendimento(s) já marcado(s) fora do novo horário continuam de pé — remarque ou cancele pela Agenda.`
    : "";

export async function saveSettings(
  input: z.input<typeof settingsSchema>
): Promise<Result> {
  try {
    await admin();
    const data = settingsSchema.parse(input);
    if (data.closeMinute <= data.openMinute) {
      return { ok: false, error: "O fechamento precisa ser depois da abertura." };
    }
    await db
      .update(settingsTable)
      .set(data)
      .where(eq(settingsTable.id, 1));
    const fora = await marcadosFora(
      null,
      (dia, ini, fim) => data.closedWeekdays.includes(dia) || ini < data.openMinute || fim > data.closeMinute
    ).catch(() => 0);
    return done(`Configurações salvas.${avisoFora(fora)}`);
  } catch (e) {
    return fail(e);
  }
}

// ───────────────────────── Bloqueios de agenda ─────────────────────────

export async function addBlock(input: {
  dateKey: string;
  startMinute: number;
  endMinute: number;
  barberId: number | null;
  reason?: string;
}): Promise<Result> {
  try {
    await admin();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dateKey ?? "")) {
      return { ok: false, error: "Escolha o dia do bloqueio." };
    }
    if (
      !Number.isFinite(input.startMinute) ||
      !Number.isFinite(input.endMinute) ||
      input.startMinute < 0 ||
      input.endMinute > 24 * 60
    ) {
      return { ok: false, error: "Preencha o horário de início e de fim." };
    }
    if (input.endMinute <= input.startMinute) {
      return { ok: false, error: "O fim precisa ser depois do início." };
    }
    const { year, month, day } = parseDateKey(input.dateKey);
    const startsAt = shopTimeToUtc(year, month, day, input.startMinute);
    const endsAt = shopTimeToUtc(year, month, day, input.endMinute);
    await db.insert(scheduleBlocks).values({
      barberId: input.barberId,
      startsAt,
      endsAt,
      reason: input.reason?.trim() || null,
    });
    // O bloqueio não mexe em quem já estava marcado: esses clientes
    // continuam confirmados. O dono precisa saber para remarcar ou avisar.
    const [{ n }] = await db
      .select({ n: rawSql<number>`count(*)` })
      .from(appointments)
      .where(
        and(
          inArray(appointments.status, ["PENDENTE", "CONFIRMADO", "EM_ANDAMENTO"]),
          lt(appointments.startsAt, endsAt),
          gt(appointments.endsAt, startsAt),
          input.barberId ? eq(appointments.barberId, input.barberId) : undefined
        )
      );
    if (Number(n) > 0) {
      return done(
        `Bloqueio criado. Atenção: ${n} atendimento(s) já marcado(s) nesse horário continuam de pé — remarque ou cancele pela Agenda.`
      );
    }
    return done("Bloqueio criado.");
  } catch (e) {
    return fail(e);
  }
}

export async function removeBlock(id: number): Promise<Result> {
  try {
    await admin();
    await db.delete(scheduleBlocks).where(eq(scheduleBlocks.id, id));
    return done("Bloqueio removido.");
  } catch (e) {
    return fail(e);
  }
}

// ───────────────────────── Agendamentos ─────────────────────────

export async function adminTransition(
  id: number,
  next: "CONFIRMADO" | "CANCELADO" | "CONCLUIDO" | "NO_SHOW" | "EM_ANDAMENTO"
): Promise<Result> {
  try {
    const session = await admin();
    await transitionAppointment(id, next, { autorUserId: session.id });
    // O mesmo recado da tela do barbeiro: "Agendamento atualizado." para
    // tudo não dizia se a comissão tinha sido lançada ou a falta desfeita.
    const RECADO: Record<typeof next, string> = {
      EM_ANDAMENTO: "Atendimento iniciado.",
      CONCLUIDO: "Atendimento concluído e comissão lançada.",
      NO_SHOW: "Marcado como falta.",
      CONFIRMADO: "Falta desfeita: o horário voltou a valer.",
      CANCELADO: "Horário cancelado.",
    };
    return done(RECADO[next]);
  } catch (e) {
    return fail(e);
  }
}

/**
 * Apaga de vez um atendimento lançado por engano ou de teste: some da
 * agenda, da comissão e do faturamento. Só o dono, e com confirmação na
 * tela. Pix/cartão pago pelo app não é apagado aqui (o dinheiro está no
 * Asaas): o registro do pagamento fica, solto do horário.
 */
export async function excluirAtendimento(id: number): Promise<Result> {
  try {
    await admin();
    const appt = await db.query.appointments.findFirst({ where: eq(appointments.id, id) });
    if (!appt) return { ok: false, error: "Esse atendimento já não existe." };
    if (appt.recurringSlotId && appt.startsAt.getTime() > Date.now()) {
      return {
        ok: false,
        error: "É um horário fixo do plano: use Cancelar horário (excluído, ele voltaria na próxima rodada do fixo).",
      };
    }
    // Fatura online em aberto sai do Asaas antes; recebido no balcão some
    // junto (era só um registro daqui).
    await cancelarCobrancasDoAgendamento(appt.id);
    const aberta = await db.query.payments.findFirst({
      where: and(eq(payments.appointmentId, appt.id), eq(payments.status, "PENDENTE")),
      columns: { id: true },
    });
    if (aberta) {
      // O Asaas não deixou apagar (fora do ar, ou o cliente acabou de pagar).
      return { ok: false, error: "Há um Pix em aberto que o Asaas não deixou cancelar agora. Tente de novo em instantes." };
    }
    await db
      .delete(payments)
      .where(and(eq(payments.appointmentId, appt.id), inArray(payments.status, ["CANCELADO", "EXPIRADO"])));
    await db.delete(payments).where(and(eq(payments.appointmentId, appt.id), eq(payments.provider, "balcao")));
    await db.delete(notifications).where(eq(notifications.appointmentId, appt.id));
    // Serviços e comissão saem junto (ON DELETE CASCADE).
    await db.delete(appointments).where(eq(appointments.id, appt.id));
    revalidatePath("/admin/salao");
    return done("Atendimento excluído. O faturamento já não conta com ele.");
  } catch (e) {
    return fail(e);
  }
}

// ───────────────────────── Equipe ─────────────────────────

const barberSchema = z.object({
  name: z.string().trim().min(3, "Informe o nome."),
  shortName: z.string().trim().min(2, "Informe o nome curto."),
  title: z.string().trim().min(2, "Informe o cargo."),
  phone: z.string().refine(isValidPhone, "Telefone inválido."),
  email: z.string().email("E-mail inválido."),
  commissionPct: z.number().int().min(0).max(100),
  isAdmin: z.boolean().default(false),
});

/** Começo da mensagem que pede confirmação para promover uma conta de cliente. */
const AVISO_CONTA_CLIENTE = "Essa pessoa já tem conta de cliente";

export async function createBarber(
  input: z.input<typeof barberSchema> & {
    password?: string;
    /** O admin confirmou: a conta de cliente com esse WhatsApp vira barbeiro. */
    converterConta?: boolean;
  }
): Promise<Result> {
  try {
    await admin();
    const data = barberSchema.parse(input);
    const phone = normalizePhone(data.phone);
    const password = input.password?.trim();
    if (!password || password.length < 6) {
      return { ok: false, error: "Defina uma senha de ao menos 6 caracteres." };
    }

    const slug = data.shortName
      .toLowerCase()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "");

    const role = data.isAdmin ? "ADMIN" : "BARBER";
    const passwordHash = await hashPassword(password);
    const userData = {
      name: data.name,
      email: data.email.toLowerCase(),
      role,
      // Telefone já existia (ex.: era cliente): a senha informada passa a
      // valer, senão o barbeiro não consegue entrar.
      passwordHash,
      active: true,
    } as const;

    let userId: number;
    const existing = await db.query.users.findFirst({ where: eq(users.phone, phone) });
    // Só uma conta "leve" (cliente sem senha, criado por um agendamento)
    // vira barbeiro por aqui. Conta com senha é de alguém: sobrescrever
    // papel e senha dela seria tomar a conta.
    if (existing?.passwordHash) {
      // Conta de cliente com senha: o próprio barbeiro já tinha usado o
      // site. Vira barbeiro só com a confirmação explícita do admin — e a
      // senha passa a ser a informada aqui. Conta da equipe nunca.
      if (existing.role !== "CLIENT") {
        return { ok: false, error: "Esse WhatsApp já é de alguém da equipe." };
      }
      if (!input.converterConta) {
        return {
          ok: false,
          error: `${AVISO_CONTA_CLIENTE} (${existing.name}). Confirme para transformá-la em conta de barbeiro — a senha passa a ser a definida aqui.`,
        };
      }
    }
    const emailDono = await db.query.users.findFirst({
      where: eq(users.email, userData.email),
    });
    if (emailDono && emailDono.id !== existing?.id) {
      return { ok: false, error: "Esse e-mail já está em outra conta." };
    }
    if (existing) {
      await db
        .update(users)
        .set({ ...userData, tokenVersion: rawSql`${users.tokenVersion} + 1` })
        .where(eq(users.id, existing.id));
      userId = existing.id;
    } else {
      const [{ id }] = await db
        .insert(users)
        .values({ phone, ...userData })
        .$returningId();
      userId = id;
    }

    const already = await db.query.barbers.findFirst({ where: eq(barbers.userId, userId) });
    if (!already) {
      await db.insert(barbers).values({
        userId,
        slug: `${slug}-${userId}`,
        shortName: data.shortName,
        title: data.title,
        commissionPct: data.commissionPct,
      });
    }

    return done("Barbeiro cadastrado.");
  } catch (e) {
    return fail(e);
  }
}

export async function updateBarber(input: {
  id: number;
  shortName: string;
  title: string;
  commissionPct: number;
  monthlyGoalCents: number;
  active: boolean;
  /** Dados da conta de login — para trocar os de demonstração pelos reais. */
  name?: string;
  email?: string;
  phone?: string;
  isAdmin?: boolean;
  /** O admin confirmou: a conta de cliente com esse WhatsApp é a mesma pessoa. */
  converterConta?: boolean;
}): Promise<Result> {
  try {
    const session = await admin();

    if (input.shortName.trim().length < 2) {
      return { ok: false, error: "Informe o nome curto (ao menos 2 letras)." };
    }
    if (!Number.isInteger(input.commissionPct) || input.commissionPct < 0 || input.commissionPct > 100) {
      return { ok: false, error: "A comissão precisa ser um número de 0 a 100." };
    }
    if (!Number.isFinite(input.monthlyGoalCents) || input.monthlyGoalCents < 0) {
      return { ok: false, error: "Meta do mês inválida." };
    }

    const cartao = await db.query.barbers.findFirst({ where: eq(barbers.id, input.id) });
    if (!cartao) return { ok: false, error: "Barbeiro não encontrado." };
    const conta = await db.query.users.findFirst({ where: eq(users.id, cartao.userId) });
    if (!conta) return { ok: false, error: "Conta do barbeiro não encontrada." };

    // Nome, e-mail, WhatsApp e papel ficam na conta (users). Sem isto, o
    // dono não tinha como transformar o barbeiro de demonstração no real:
    // o site seguia mostrando o nome antigo e o login seguia o mesmo.
    const contaPatch: Partial<typeof users.$inferInsert> = {};
    let mudouAcesso = false;
    // Conta de cliente da mesma pessoa (o barbeiro real já cortou aqui ou
    // veio na importação): sem juntar, trocar o barbeiro de demonstração
    // pelo real esbarrava em "esse WhatsApp já é de outra conta".
    let clienteParaJuntar: typeof users.$inferSelect | undefined;
    if (input.name !== undefined) {
      const nome = input.name.trim();
      if (nome.length < 3) return { ok: false, error: "Informe o nome completo." };
      if (nome !== conta.name) contaPatch.name = nome;
    }
    if (input.email !== undefined) {
      const email = input.email.trim().toLowerCase();
      if (!z.string().email().safeParse(email).success) return { ok: false, error: "E-mail inválido." };
      if (email !== (conta.email ?? "")) {
        const outro = await db.query.users.findFirst({ where: eq(users.email, email) });
        if (outro && outro.id !== conta.id) {
          if (outro.role !== "CLIENT") return { ok: false, error: "Esse e-mail já está em outra conta." };
          if (!input.converterConta) {
            return {
              ok: false,
              error: `${AVISO_CONTA_CLIENTE} com esse e-mail (${outro.name}). Confirme se é a mesma pessoa: o histórico de cliente passa para a conta do barbeiro.`,
            };
          }
          clienteParaJuntar = outro;
        }
        contaPatch.email = email;
        mudouAcesso = true;
      }
    }
    if (input.phone !== undefined) {
      if (!isValidPhone(input.phone)) return { ok: false, error: "WhatsApp inválido." };
      const phone = normalizePhone(input.phone);
      if (phone !== conta.phone) {
        const outro = await db.query.users.findFirst({ where: eq(users.phone, phone) });
        if (outro && outro.id !== conta.id) {
          if (outro.role !== "CLIENT") {
            return { ok: false, error: `Esse WhatsApp já é de outra conta da equipe (${outro.name}).` };
          }
          if (clienteParaJuntar && clienteParaJuntar.id !== outro.id) {
            return { ok: false, error: "Esse WhatsApp e esse e-mail são de duas contas de cliente diferentes. Corrija um deles." };
          }
          if (!input.converterConta) {
            return {
              ok: false,
              error: `${AVISO_CONTA_CLIENTE} com esse WhatsApp (${outro.name}). Confirme se é a mesma pessoa: o histórico de cliente passa para a conta do barbeiro.`,
            };
          }
          clienteParaJuntar = outro;
        }
        contaPatch.phone = phone;
        mudouAcesso = true;
      }
    }
    if (input.isAdmin !== undefined) {
      const role = input.isAdmin ? "ADMIN" : "BARBER";
      if (role !== conta.role) {
        if (role === "BARBER") {
          if (conta.id === session.id) {
            return { ok: false, error: "Você não pode tirar o seu próprio acesso de administrador." };
          }
          const [{ n }] = await db
            .select({ n: rawSql<number>`count(*)` })
            .from(users)
            .where(and(eq(users.role, "ADMIN"), eq(users.active, true)));
          if (Number(n) <= 1) {
            return { ok: false, error: "Esse é o último administrador ativo." };
          }
        }
        contaPatch.role = role;
        mudouAcesso = true;
      }
    }

    // Desativar um barbeiro desativa a conta dele. Sem esta guarda o admin
    // desativa o próprio cartão e fica trancado para fora do sistema — não
    // existe outra porta para voltar. Aconteceu num teste aqui.
    if (!input.active) {
      const alvoAtual = await db.query.barbers.findFirst({
        where: eq(barbers.id, input.id),
      });
      if (alvoAtual?.userId === session.id) {
        return {
          ok: false,
          error:
            "Você não pode desativar a própria conta — ficaria sem acesso ao painel. Peça a outro administrador.",
        };
      }
      if (alvoAtual) {
        const dono = await db.query.users.findFirst({
          where: eq(users.id, alvoAtual.userId),
        });
        if (dono?.role === "ADMIN") {
          const [{ n }] = await db
            .select({ n: rawSql<number>`count(*)` })
            .from(users)
            .where(and(eq(users.role, "ADMIN"), eq(users.active, true)));
          if (Number(n) <= 1) {
            return {
              ok: false,
              error:
                "Esse é o último administrador ativo. Promova outra pessoa antes de desativá-lo.",
            };
          }
        }
      }
    }

    // Juntar com a conta de cliente da mesma pessoa: o histórico dela
    // (horários, plano, fixo, pedidos) passa para a conta do barbeiro, e o
    // cadastro de cliente sai do caminho — sem telefone nem e-mail, e
    // desativado — liberando os dois para a conta da equipe.
    if (clienteParaJuntar) {
      const velho = clienteParaJuntar.id;
      const { payments, pushSubscriptions } = await import("@/db/schema");
      await db.update(appointments).set({ clientUserId: conta.id }).where(eq(appointments.clientUserId, velho));
      await db.update(subscriptions).set({ userId: conta.id }).where(eq(subscriptions.userId, velho));
      await db.update(recurringSlots).set({ userId: conta.id }).where(eq(recurringSlots.userId, velho));
      await db.update(planRequests).set({ userId: conta.id }).where(eq(planRequests.userId, velho));
      await db.update(payments).set({ userId: conta.id }).where(eq(payments.userId, velho));
      await db.update(notifications).set({ userId: conta.id }).where(eq(notifications.userId, velho));
      await db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, velho));
      const reservados = (
        await db.select({ phone: users.phone }).from(users).where(like(users.phone, "00%"))
      ).map((u) => u.phone);
      await db
        .update(users)
        .set({
          phone: nextPlaceholderPhone(reservados),
          email: null,
          active: false,
          tokenVersion: rawSql`${users.tokenVersion} + 1`,
        })
        .where(eq(users.id, velho));
    }

    // As guardas acima recusam ANTES de gravar qualquer coisa: gravar a
    // conta e depois recusar a desativação deixava nome/e-mail salvos com
    // a tela mostrando só o erro.
    if (Object.keys(contaPatch).length > 0) {
      await db
        .update(users)
        .set(mudouAcesso ? { ...contaPatch, tokenVersion: rawSql`${users.tokenVersion} + 1` } : contaPatch)
        .where(eq(users.id, conta.id));
      // Mexendo no próprio cartão: renova o cookie com a versão nova (e o
      // nome novo), senão trocar o próprio e-mail ou WhatsApp deslogava
      // no mesmo clique.
      if (conta.id === session.id) {
        const eu = await db.query.users.findFirst({ where: eq(users.id, session.id) });
        cookies().set(
          SESSION_COOKIE,
          await signSession({ ...session, name: eu?.name ?? session.name, v: eu?.tokenVersion ?? session.v }),
          sessionCookieOptions
        );
      }
    }

    await db
      .update(barbers)
      .set({
        shortName: input.shortName.trim(),
        title: input.title.trim(),
        commissionPct: input.commissionPct,
        monthlyGoalCents: Math.max(0, Math.round(input.monthlyGoalCents)),
        active: input.active,
      })
      .where(eq(barbers.id, input.id));
    // Sair da agenda é sair do sistema: a conta acompanha, e a sessão que
    // ainda estiver aberta no celular dele cai na próxima requisição.
    const alvo = await db.query.barbers.findFirst({ where: eq(barbers.id, input.id) });
    if (alvo) {
      await db
        .update(users)
        .set({ active: input.active })
        .where(eq(users.id, alvo.userId));
    }
    if (input.active) return done("Barbeiro atualizado.");

    // Os avulsos futuros dele não podem ficar de pé: ninguém vai atender,
    // o cliente aparece na porta e o horário nem consta mais na agenda de
    // quem ficou. São cancelados um a um (não em lote) porque cada
    // cancelamento avisa o cliente pelo WhatsApp.
    const futuros = await db
      .select({ id: appointments.id })
      .from(appointments)
      .where(
        and(
          eq(appointments.barberId, input.id),
          gt(appointments.startsAt, new Date()),
          inArray(appointments.status, ["PENDENTE", "CONFIRMADO"])
        )
      );
    let cancelados = 0;
    for (const a of futuros) {
      try {
        await transitionAppointment(a.id, "CANCELADO", { autorUserId: session.id, semAvisoAEquipe: true });
        cancelados++;
      } catch (e) {
        console.error("Falha ao cancelar agendamento do barbeiro desativado:", e);
      }
    }

    // Quem tinha fixo com ele fica sem: o fixo é desligado e as semanas
    // futuras saem da agenda. Sem isso o membro veria um fixo "ativo" que
    // nunca mais materializa, e o barbeiro sairia com a agenda ocupada.
    const fixos = await db
      .select({ id: recurringSlots.id })
      .from(recurringSlots)
      .where(
        and(eq(recurringSlots.barberId, input.id), eq(recurringSlots.active, true))
      );
    const avisaWhatsapp = await whatsappEnviando().catch(() => false);
    const aviso = cancelados
      ? ` ${cancelados} agendamento(s) futuro(s) cancelado(s) — ${
          avisaWhatsapp ? "os clientes foram avisados pelo WhatsApp" : "avise os clientes (o WhatsApp ainda não está conectado)"
        }.`
      : "";
    if (fixos.length === 0) {
      return done(`Barbeiro desativado e acesso encerrado.${aviso}`);
    }
    const ids = fixos.map((f) => f.id);
    await db
      .update(recurringSlots)
      .set({ active: false })
      .where(inArray(recurringSlots.id, ids));
    const liberados = await cancelFutureOccurrences(ids);
    return done(
      `Barbeiro desativado e acesso encerrado.${aviso} ${ids.length} horário(s) fixo(s) desligado(s)${
        liberados > 0 ? ` e ${liberados} agendamento(s) liberado(s)` : ""
      } — avise os membros que tinham horário fixo com ele.`
    );
  } catch (e) {
    return fail(e);
  }
}

export async function setBarberHours(input: {
  barberId: number;
  weekday: number;
  openMinute: number | null;
  closeMinute: number | null;
  /** Marca o dia como folga desse profissional. */
  folga?: boolean;
}): Promise<Result> {
  try {
    await admin();
    const { barberHours } = await import("@/db/schema");
    if (!Number.isInteger(input.weekday) || input.weekday < 0 || input.weekday > 6) {
      return { ok: false, error: "Dia da semana inválido." };
    }
    if (input.folga) {
      // Folga é uma linha 0–0 (lib/schedule: workingWindows).
      await db
        .insert(barberHours)
        .values({ barberId: input.barberId, weekday: input.weekday, openMinute: 0, closeMinute: 0 })
        .onDuplicateKeyUpdate({ set: { openMinute: 0, closeMinute: 0 } });
      const fora = await marcadosFora(input.barberId, (dia) => dia === input.weekday).catch(() => 0);
      return done(`Folga marcada nesse dia.${avisoFora(fora)}`);
    }
    if (input.openMinute === null || input.closeMinute === null) {
      // Dia em branco segue o horário da loja — e só ele: os outros dias
      // continuam como estavam.
      await db
        .delete(barberHours)
        .where(
          and(
            eq(barberHours.barberId, input.barberId),
            eq(barberHours.weekday, input.weekday)
          )
        );
      return done("Esse dia volta a seguir o horário da loja.");
    }
    if (input.closeMinute <= input.openMinute) {
      return { ok: false, error: "O fim precisa ser depois do início." };
    }
    await db
      .insert(barberHours)
      .values({
        barberId: input.barberId,
        weekday: input.weekday,
        openMinute: input.openMinute,
        closeMinute: input.closeMinute,
      })
      .onDuplicateKeyUpdate({
        set: { openMinute: input.openMinute, closeMinute: input.closeMinute },
      });
    const abre = input.openMinute;
    const fecha = input.closeMinute;
    const fora = await marcadosFora(
      input.barberId,
      (dia, ini, fim) => dia === input.weekday && (ini < abre || fim > fecha)
    ).catch(() => 0);
    return done(`Jornada salva.${avisoFora(fora)}`);
  } catch (e) {
    return fail(e);
  }
}

export async function upsertCommissionTier(input: {
  id?: number;
  barberId: number | null;
  minRevenueCents: number;
  barberPct: number;
  label?: string;
}): Promise<Result> {
  try {
    await admin();
    if (!Number.isInteger(input.minRevenueCents) || input.minRevenueCents <= 0) {
      return { ok: false, error: "Informe a partir de quanto gerado no mês vale a faixa (ex.: 8.000)." };
    }
    if (!Number.isInteger(input.barberPct) || input.barberPct < 0 || input.barberPct > 100) {
      return { ok: false, error: "A comissão da faixa precisa ser de 0 a 100%." };
    }
    if (input.id) {
      await db
        .update(commissionTiers)
        .set({
          barberId: input.barberId,
          minRevenueCents: input.minRevenueCents,
          barberPct: input.barberPct,
          label: input.label?.trim() || null,
        })
        .where(eq(commissionTiers.id, input.id));
    } else {
      await db.insert(commissionTiers).values({
        barberId: input.barberId,
        minRevenueCents: input.minRevenueCents,
        barberPct: input.barberPct,
        label: input.label?.trim() || null,
      });
    }
    return done("Faixa de comissão salva.");
  } catch (e) {
    return fail(e);
  }
}

export async function removeCommissionTier(id: number): Promise<Result> {
  try {
    await admin();
    await db.delete(commissionTiers).where(eq(commissionTiers.id, id));
    return done("Faixa removida.");
  } catch (e) {
    return fail(e);
  }
}

// ───────────────────────── Catálogo ─────────────────────────

const money = z
  .number({ message: "Valor inválido." })
  .int("Valor inválido.")
  .min(0, "Valor não pode ser negativo.");

const serviceSchema = z.object({
  id: z.number().int().optional(),
  name: z.string().trim().min(2, "Informe o nome do serviço."),
  description: z.string().trim().max(200, "Descrição: no máximo 200 caracteres.").default(""),
  priceCents: money,
  durationMin: z.number({ message: "Informe a duração em minutos." }).int().min(5, "A duração mínima é 5 minutos.").max(480, "A duração máxima é 8 horas."),
  tag: z.string().trim().max(30, "Selo: no máximo 30 caracteres.").nullable().default(null),
  active: z.boolean().default(true),
});

export async function saveService(
  input: z.input<typeof serviceSchema>
): Promise<Result> {
  try {
    await admin();
    const data = serviceSchema.parse(input);
    if (data.id) {
      await db
        .update(services)
        .set({
          name: data.name,
          description: data.description,
          priceCents: data.priceCents,
          durationMin: data.durationMin,
          tag: data.tag,
          active: data.active,
        })
        .where(eq(services.id, data.id));
    } else {
      const slug = await slugLivre(
        "services",
        data.name
          .toLowerCase()
          .normalize("NFD")
          .replace(/[̀-ͯ]/g, "")
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/(^-|-$)/g, "") || `servico-${Date.now()}`
      );
      await db.insert(services).values({
        slug,
        name: data.name,
        description: data.description,
        priceCents: data.priceCents,
        durationMin: data.durationMin,
        tag: data.tag,
        active: data.active,
        sortOrder: 99,
      });
    }
    return done("Serviço salvo.");
  } catch (e) {
    return fail(e);
  }
}

// Preço por turno: outro valor para o serviço em certos dias e horários.
const hhmm = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, "Horário inválido. Use HH:MM.")
  .transform((v) => Number(v.slice(0, 2)) * 60 + Number(v.slice(3)));

const priceRuleSchema = z
  .object({
    id: z.number().int().optional(),
    serviceId: z.number().int(),
    label: z.string().trim().max(40, "Nome do turno: no máximo 40 caracteres.").default(""),
    weekdays: z
      .array(z.number().int().min(0).max(6))
      .min(1, "Escolha pelo menos um dia da semana."),
    start: hhmm,
    end: hhmm,
    priceCents: money,
  })
  .refine((d) => d.end > d.start, {
    message: "O horário final precisa ser depois do inicial.",
  });

export async function saveServicePriceRule(
  input: z.input<typeof priceRuleSchema>
): Promise<Result> {
  try {
    await admin();
    const d = priceRuleSchema.parse(input);
    const valores = {
      serviceId: d.serviceId,
      label: d.label,
      weekdays: [...new Set(d.weekdays)].sort((a, b) => a - b),
      startMin: d.start,
      endMin: d.end,
      priceCents: d.priceCents,
    };
    if (d.id) {
      await db.update(servicePriceRules).set(valores).where(eq(servicePriceRules.id, d.id));
    } else {
      await db.insert(servicePriceRules).values(valores);
    }
    // Quem já marcou mantém o preço do dia em que marcou.
    return done("Preço por turno salvo. Vale para os próximos agendamentos.");
  } catch (e) {
    return fail(e);
  }
}

export async function removeServicePriceRule(id: number): Promise<Result> {
  try {
    await admin();
    await db.delete(servicePriceRules).where(eq(servicePriceRules.id, id));
    return done("Preço por turno removido.");
  } catch (e) {
    return fail(e);
  }
}

/**
 * Pedido do Bryan: ordenar os serviços. Sobe ou desce um serviço uma
 * posição; a ordem vale no agendamento, no site e no WhatsApp. Renumera
 * todos (10, 20, 30…), porque os serviços novos entravam todos com 99.
 */
export async function moverServico(id: number, direcao: "subir" | "descer"): Promise<Result> {
  try {
    await admin();
    const todos = await db
      .select({ id: services.id })
      .from(services)
      .orderBy(asc(services.sortOrder), asc(services.id));
    const i = todos.findIndex((s) => s.id === id);
    if (i < 0) return { ok: false, error: "Serviço não encontrado." };
    const j = direcao === "subir" ? i - 1 : i + 1;
    if (j < 0 || j >= todos.length) return { ok: true, message: "Já está na ponta." };
    [todos[i], todos[j]] = [todos[j], todos[i]];
    for (let k = 0; k < todos.length; k++) {
      await db.update(services).set({ sortOrder: (k + 1) * 10 }).where(eq(services.id, todos[k].id));
    }
    return done("Ordem salva.");
  } catch (e) {
    return fail(e);
  }
}

export async function toggleService(id: number, active: boolean): Promise<Result> {
  try {
    await admin();
    await db.update(services).set({ active }).where(eq(services.id, id));
    if (active) return done("Serviço ativado.");

    // Horário fixo guarda a lista de serviços. Tirando um do catálogo, o
    // fixo de quem o escolheu encolhe — e, se era o único, para de
    // materializar sem avisar ninguém. O dono precisa saber agora, não
    // pela reclamação do membro daqui a duas semanas.
    const fixos = await db
      .select({ id: recurringSlots.id, serviceIds: recurringSlots.serviceIds })
      .from(recurringSlots)
      .where(eq(recurringSlots.active, true));
    const afetados = fixos.filter((f) => (f.serviceIds ?? []).includes(id));
    const orfaos = afetados.filter(
      (f) => (f.serviceIds ?? []).filter((x) => x !== id).length === 0
    );
    if (afetados.length === 0) return done("Serviço desativado.");
    return done(
      `Serviço desativado. ${afetados.length} horário(s) fixo(s) usavam ele` +
        (orfaos.length
          ? ` — ${orfaos.length} ficaram sem nenhum serviço e vão parar de reservar. Avise os membros.`
          : " e passam a reservar só o resto.")
    );
  } catch (e) {
    return fail(e);
  }
}

const planSchema = z.object({
  id: z.number().int().optional(),
  name: z.string().trim().min(2, "Informe o nome do plano."),
  kicker: z.string().trim().max(40, "Rótulo: no máximo 40 caracteres.").default(""),
  tagline: z.string().trim().max(120, "Chamada: no máximo 120 caracteres.").default(""),
  priceCents: money,
  annualPriceCents: money,
  features: z.array(z.string().trim().min(1)).max(10, "No máximo 10 benefícios."),
  highlight: z.boolean().default(false),
  badge: z.string().trim().max(30, "Selo: no máximo 30 caracteres.").nullable().default(null),
  active: z.boolean().default(true),
  serviceIds: z.array(z.number().int()).default([]),
  /** Cota mensal por serviço ("id" → vezes por mês; vazio = ilimitado). */
  quotas: z.record(z.string(), z.number().int().min(1, "A cota mínima é 1 por mês.").max(31).nullable()).default({}),
  monthlyLimit: z.number().int().min(1, "O mínimo é 1 atendimento por mês.").max(60).nullable().default(null),
});

export async function savePlan(
  input: z.input<typeof planSchema>
): Promise<Result> {
  try {
    await admin();
    const data = planSchema.parse(input);
    let planId = data.id;

    if (planId) {
      await db
        .update(plans)
        .set({
          name: data.name,
          kicker: data.kicker,
          tagline: data.tagline,
          priceCents: data.priceCents,
          annualPriceCents: data.annualPriceCents,
          features: data.features,
          highlight: data.highlight,
          badge: data.badge,
          active: data.active,
          monthlyLimit: data.monthlyLimit,
        })
        .where(eq(plans.id, planId));
    } else {
      const slug = await slugLivre(
        "plans",
        data.name
          .toLowerCase()
          .normalize("NFD")
          .replace(/[̀-ͯ]/g, "")
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/(^-|-$)/g, "") || `plano-${Date.now()}`
      );
      const [{ id }] = await db
        .insert(plans)
        .values({
          slug,
          name: data.name,
          kicker: data.kicker,
          tagline: data.tagline,
          priceCents: data.priceCents,
          annualPriceCents: data.annualPriceCents,
          features: data.features,
          highlight: data.highlight,
          badge: data.badge,
          active: data.active,
          monthlyLimit: data.monthlyLimit,
          sortOrder: 99,
        })
        .$returningId();
      planId = id;
    }

    // Só um plano pode ser o destaque da vitrine.
    if (data.highlight && planId) {
      await db
        .update(plans)
        .set({ highlight: false })
        .where(and(eq(plans.highlight, true)));
      await db.update(plans).set({ highlight: true }).where(eq(plans.id, planId));
    }

    await db.delete(planServices).where(eq(planServices.planId, planId!));
    if (data.serviceIds.length > 0) {
      await db
        .insert(planServices)
        .values(
          data.serviceIds.map((sid) => ({
            planId: planId!,
            serviceId: sid,
            monthlyQuota: data.quotas[String(sid)] ?? null,
          }))
        )
        .onDuplicateKeyUpdate({ set: { planId: rawSql`${planServices.planId}` } });
    }

    return done("Plano salvo.");
  } catch (e) {
    return fail(e);
  }
}

// ───────────────────────── Clientes ─────────────────────────

/** Assina um cliente num plano (uso interno até o gateway entrar). */
/**
 * Corrige o cadastro de um cliente.
 *
 * Existe principalmente para completar quem veio do sistema antigo sem
 * telefone: o número é a chave, então trocá-lo exige conferir se já não é
 * de outra pessoa. Conta com senha própria não tem o nome mexido por aqui.
 */
export async function updateClient(input: {
  userId: number;
  name: string;
  phone: string;
  /** CPF para a cobrança online (Asaas). Vazio apaga; ausente não mexe. */
  cpf?: string;
  email?: string;
}): Promise<Result> {
  try {
    await admin();
    const name = input.name.trim();
    if (name.length < 2) return { ok: false, error: "Informe o nome do cliente." };

    const atual = await db.query.users.findFirst({ where: eq(users.id, input.userId) });
    if (!atual) return { ok: false, error: "Cliente não encontrado." };
    if (atual.role !== "CLIENT") {
      return { ok: false, error: "Use a tela de Equipe para editar quem trabalha aqui." };
    }

    const bruto = input.phone.trim();
    let phone = atual.phone;
    if (bruto) {
      if (!isValidPhone(bruto)) {
        return { ok: false, error: "Telefone inválido. Use DDD + número." };
      }
      phone = normalizePhone(bruto);
      if (phone !== atual.phone) {
        const dono = await db.query.users.findFirst({ where: eq(users.phone, phone) });
        if (dono && dono.id !== atual.id) {
          return {
            ok: false,
            error: `Esse telefone já é de ${dono.name}. Um número, um cadastro.`,
          };
        }
      }
    }

    let cpf = atual.cpf;
    if (input.cpf !== undefined) {
      const d = soDigitosCpf(input.cpf);
      if (d && !cpfValido(d)) return { ok: false, error: "CPF inválido. Confira os números." };
      cpf = d || null;
    }

    let email = atual.email;
    if (input.email !== undefined) {
      const e = normalizarEmail(input.email);
      if (e === false) return { ok: false, error: "E-mail inválido. Confira o endereço." };
      if (e) {
        const outro = await db.query.users.findFirst({ where: eq(users.email, e), columns: { id: true } });
        if (outro && outro.id !== input.userId) return { ok: false, error: "Esse e-mail já está em outra conta." };
      }
      email = e;
    }
    await db.update(users).set({ name, phone, cpf, email }).where(eq(users.id, input.userId));
    if (phone !== atual.phone) {
      // O número novo vale também para os próximos horários e para os
      // lembretes já na fila: senão eles continuavam indo para o antigo, e
      // o robô do WhatsApp não reconhecia o cliente pelo número novo.
      await db
        .update(appointments)
        .set({ clientPhone: phone })
        .where(
          and(
            eq(appointments.clientUserId, input.userId),
            gt(appointments.startsAt, new Date()),
            inArray(appointments.status, ["PENDENTE", "CONFIRMADO"])
          )
        );
      await db
        .update(notifications)
        .set({ phone })
        .where(and(eq(notifications.userId, input.userId), eq(notifications.status, "PENDENTE")));
    }
    return done(
      phone !== atual.phone ? "Cadastro atualizado." : "Nome atualizado."
    );
  } catch (e) {
    return fail(e);
  }
}

/**
 * Cadastra um cliente pelo balcão, sem marcar horário.
 *
 * Antes só entrava gente no sistema de duas formas: agendando ou pela
 * importação do CSV. Quem chegava na loja e pedia "me cadastra aí" ficava
 * de fora até marcar alguma coisa.
 */
export async function createClientManually(input: {
  name: string;
  phone: string;
}): Promise<Result> {
  try {
    await admin();
    const name = input.name.trim();
    if (name.length < 2) return { ok: false, error: "Informe o nome do cliente." };
    if (!isValidPhone(input.phone)) {
      return { ok: false, error: "Telefone inválido. Use DDD + número." };
    }
    const phone = normalizePhone(input.phone);
    const existente = await db.query.users.findFirst({
      where: eq(users.phone, phone),
    });
    if (existente) {
      // O telefone é a chave do cadastro: em vez de criar um segundo
      // registro para a mesma pessoa, manda para a ficha que já existe.
      return {
        ok: false,
        error: `Esse telefone já é de ${existente.name}. Abra a ficha dele para editar.`,
      };
    }
    await db.insert(users).values({ name, phone, role: "CLIENT" });
    return done("Cliente cadastrado.");
  } catch (e) {
    return fail(e);
  }
}

/** Tira o horário fixo de um membro e devolve as semanas para a agenda. */
export async function liberarFixoDoCliente(userId: number): Promise<Result> {
  try {
    await admin();
    const liberados = await desligarFixosDe([userId]);
    return done(
      liberados > 0
        ? `Horário fixo encerrado — ${liberados} semana(s) liberada(s) na agenda.`
        : "Horário fixo encerrado."
    );
  } catch (e) {
    return fail(e);
  }
}

/**
 * Marca um horário em nome do cliente, pelo balcão.
 *
 * O nome e o telefone saem do cadastro — digitar de novo criaria um
 * segundo registro para a mesma pessoa, já que o telefone é a chave. Quem
 * entrou sem telefone precisa ser completado antes: sem número não há como
 * mandar lembrete nem confirmar.
 */
export async function bookForClient(input: {
  userId: number;
  serviceIds: number[];
  dateKey: string;
  time: string;
  barberId: number | null;
  notes?: string;
}): Promise<Result> {
  try {
    const session = await admin();
    const cliente = await db.query.users.findFirst({
      where: eq(users.id, input.userId),
    });
    if (!cliente || cliente.role !== "CLIENT") {
      return { ok: false, error: "Cliente não encontrado." };
    }
    if (isPlaceholderPhone(cliente.phone)) {
      return {
        ok: false,
        error: "Complete o WhatsApp deste cliente antes de marcar um horário.",
      };
    }
    if (input.serviceIds.length === 0) {
      return { ok: false, error: "Escolha ao menos um serviço." };
    }

    const appt = await createBooking({
      serviceIds: input.serviceIds,
      dateKey: input.dateKey,
      time: input.time,
      barberId: input.barberId,
      clientName: cliente.name,
      clientPhone: cliente.phone,
      notes: input.notes,
      userId: cliente.id,
      // Encaixe do balcão: não é pedido público, então não esbarra na
      // pausa da agenda nem na antecedência mínima.
      autorUserId: session.id,
    });
    return done(`Horário marcado. Código ${appt.code}.`);
  } catch (e) {
    return fail(e);
  }
}

/**
 * "Pago até" escolhido pelo admin (AAAA-MM-DD): o plano vale até o fim
 * desse dia, e a 1ª cobrança do sistema vence nele. Para quem já pagou o
 * mês por fora e só deve ser cobrado a partir do mês que vem.
 */
function fimDoDia(dateKey: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return null;
  const { year, month, day } = parseDateKey(dateKey);
  const d = shopTimeToUtc(year, month, day, 23 * 60 + 59);
  const hoje = Date.now();
  if (Number.isNaN(d.getTime()) || d.getTime() <= hoje || d.getTime() > hoje + 400 * 86400_000) return null;
  return d;
}

export async function subscribeClient(input: {
  userId: number;
  planId: number;
  cycle: "MENSAL" | "ANUAL";
  /** Primeira cobrança em (AAAA-MM-DD): já pagou até lá por fora. */
  primeiraCobranca?: string;
  /** Como cobrar sozinho quando vencer. */
  forma?: "PIX" | "CARTAO";
}): Promise<Result> {
  try {
    await admin();
    const pagoAte = input.primeiraCobranca ? fimDoDia(input.primeiraCobranca) : null;
    if (input.primeiraCobranca && !pagoAte) {
      return { ok: false, error: "Escolha uma data de primeira cobrança a partir de amanhã." };
    }
    const tinhaPlano = await db.query.subscriptions.findFirst({
      where: and(eq(subscriptions.userId, input.userId), eq(subscriptions.status, "ATIVA")),
    });
    // Trocar de plano não mexe no "pago até": recomeçar o ciclo hoje
    // apagava meses já pagos do anual, ou dava meses de graça. Pagou o
    // novo ciclo agora? É o "Registrar renovação" que estende.
    const mantemVencimento = !!tinhaPlano && tinhaPlano.renewsAt.getTime() > Date.now();
    // A assinatura antiga sai: o cartão recorrente e as mensalidades em
    // aberto dela também (no plano novo o membro escolhe como pagar).
    const parou = await encerrarCartaoRecorrente(input.userId);
    if (!parou.ok) return { ok: false, error: parou.error };
    await cancelarCobrancasDoPlano(input.userId);
    const renewsAt = pagoAte ?? (mantemVencimento ? tinhaPlano!.renewsAt : nextRenewal(new Date(), input.cycle));

    // Encerra o que estiver em aberto — ativa OU vencida. Só a ativa era
    // encerrada, então trocar o plano de quem estava devendo deixava duas
    // assinaturas de pé: a nova valendo e a velha inflando "planos
    // vencidos" e a receita do mês.
    await db
      .update(subscriptions)
      .set({ status: "CANCELADA", canceledAt: new Date() })
      .where(
        and(
          eq(subscriptions.userId, input.userId),
          inArray(subscriptions.status, ["ATIVA", "INADIMPLENTE"])
        )
      );

    await db.insert(subscriptions).values({
      userId: input.userId,
      planId: input.planId,
      cycle: input.cycle,
      renewsAt,
      billingPref: input.forma ?? null,
    });
    // O pedido que a pessoa fez pelo site fica resolvido junto. Ativar pela
    // ficha (ou trocar pelo Clube) deixava o pedido em "Pedidos de
    // assinatura", e um "Ativar" depois recomeçava o ciclo.
    await db
      .update(planRequests)
      .set({ status: "ATENDIDA" })
      .where(and(eq(planRequests.userId, input.userId), eq(planRequests.status, "ABERTA")));
    // O cliente que ligou os avisos fica sabendo na hora.
    await avisarPlanoAtivado({ userId: input.userId, planId: input.planId });
    if (pagoAte) {
      const venc = utcToShopParts(renewsAt).dateKey;
      const sem = (await db.query.users.findFirst({ where: eq(users.id, input.userId), columns: { cpf: true } }))?.cpf
        ? ""
        : " Atenção: preencha o CPF do cliente (Editar), senão o Asaas não gera a cobrança.";
      return done(
        `Plano ativo. Nada é cobrado agora: a 1ª cobrança (${input.forma === "CARTAO" ? "cartão automático" : "Pix"}) vence em ${venc.slice(8, 10)}/${venc.slice(5, 7)} e sai sozinha 3 dias antes.${sem}`
      );
    }
    if (mantemVencimento) {
      const venc = utcToShopParts(renewsAt).dateKey;
      return done(
        `Plano trocado. O vencimento continua em ${venc.slice(8, 10)}/${venc.slice(5, 7)} — se o cliente pagou um ciclo novo agora, use Registrar renovação.`
      );
    }
    return done(tinhaPlano ? "Plano trocado." : "Assinatura ativada.");
  } catch (e) {
    return fail(e);
  }
}

/** Registra o pagamento do ciclo e estende a assinatura. */
export async function renewSubscription(userId: number): Promise<Result> {
  try {
    await admin();
    const current = await db.query.subscriptions.findFirst({
      where: and(
        eq(subscriptions.userId, userId),
        inArray(subscriptions.status, ["ATIVA", "INADIMPLENTE"])
      ),
      orderBy: (s, { desc }) => [desc(s.startedAt)],
    });
    if (!current) return { ok: false, error: "Esse cliente não tem assinatura." };
    // Pago no balcão: a mensalidade em aberto (Pix automático) sai, senão o
    // membro pagaria de novo pelo app.
    await cancelarCobrancasDoPlano(userId);
    await db
      .update(subscriptions)
      .set({
        status: "ATIVA",
        renewsAt: nextRenewal(current.renewsAt, current.cycle),
        canceledAt: null,
      })
      .where(eq(subscriptions.id, current.id));
    // Pedido de plano em aberto fica resolvido: senão um "Ativar" depois
    // recomeçava o ciclo que acabou de ser pago.
    await db
      .update(planRequests)
      .set({ status: "ATENDIDA" })
      .where(and(eq(planRequests.userId, userId), eq(planRequests.status, "ABERTA")));
    await avisarPlanoAtivado({ userId, planId: current.planId, renovacao: true });
    return done("Renovação registrada.");
  } catch (e) {
    return fail(e);
  }
}

/** Admin define uma nova senha para qualquer conta (cliente ou equipe). */
export async function resetUserPassword(input: {
  userId: number;
  password: string;
}): Promise<Result> {
  try {
    const session = await admin();
    if (input.password.trim().length < 6) {
      return { ok: false, error: "A senha precisa ter ao menos 6 caracteres." };
    }
    // Senha redefinida pelo balcão: toda sessão antiga da conta cai.
    await db
      .update(users)
      .set({
        passwordHash: await hashPassword(input.password.trim()),
        tokenVersion: rawSql`${users.tokenVersion} + 1`,
      })
      .where(eq(users.id, input.userId));

    // Redefinindo a própria senha pelo painel: sem renovar o cookie, o admin
    // se deslogaria no mesmo clique (a versão do token acabou de subir).
    if (input.userId === session.id) {
      const eu = await db.query.users.findFirst({ where: eq(users.id, session.id) });
      cookies().set(
        SESSION_COOKIE,
        await signSession({ ...session, v: eu?.tokenVersion ?? 0 }),
        sessionCookieOptions
      );
      return done("Sua senha foi trocada. As outras sessões suas foram encerradas.");
    }
    return done("Senha redefinida. A pessoa precisa entrar de novo.");
  } catch (e) {
    return fail(e);
  }
}

export async function cancelSubscription(userId: number): Promise<Result> {
  try {
    await admin();
    // Vencida também é cancelável: antes o botão não fazia nada para quem
    // estava devendo, e a assinatura ficava pendurada para sempre.
    const alvos = await db
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(
        and(
          eq(subscriptions.userId, userId),
          inArray(subscriptions.status, ["ATIVA", "INADIMPLENTE"])
        )
      );
    if (alvos.length === 0) {
      return { ok: false, error: "Esse cliente não tem plano em aberto." };
    }
    // Cartão recorrente: o Asaas para de cobrar — sem confirmação, não
    // cancela (senão o cartão seguiria sendo cobrado). Mensalidade em
    // aberto também sai.
    const parou = await encerrarCartaoRecorrente(userId);
    if (!parou.ok) return { ok: false, error: parou.error };
    await cancelarCobrancasDoPlano(userId);
    await db
      .update(subscriptions)
      .set({ status: "CANCELADA", canceledAt: new Date() })
      .where(
        inArray(
          subscriptions.id,
          alvos.map((a) => a.id)
        )
      );

    // O horário fixo é benefício de membro: sem plano, a cadeira volta para
    // a agenda. Sem isto o ex-membro seguia ocupando o mesmo horário toda
    // semana e o barbeiro não conseguia vender aquele espaço.
    const liberados = await desligarFixosDe([userId]);
    return done(
      liberados > 0
        ? `Assinatura cancelada. O horário fixo foi liberado (${liberados} horário(s) futuro(s)) — avise o cliente: ele não recebe aviso automático desses horários.`
        : "Assinatura cancelada."
    );
  } catch (e) {
    return fail(e);
  }
}

/**
 * Importa clientes do sistema antigo.
 * Aceita CSV com cabeçalho: nome,telefone[,email]. Linhas inválidas são
 * relatadas em vez de derrubar a importação inteira.
 */
export type ImportResult = Result & {
  criados?: number;
  atualizados?: number;
  skipped?: string[];
};

/** Quantos registros por INSERT/SELECT. Segura o tamanho do pacote SQL. */
const LOTE = 200;

function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

/**
 * Importa a base do sistema antigo.
 *
 * A leitura e as decisões ficam em lib/import.ts (testável); aqui é só o
 * banco — e em lote: uma base de mil clientes daria uns três mil
 * round-trips ao TiDB linha a linha e estouraria o tempo da função.
 */
export async function importClients(csv: string): Promise<ImportResult> {
  try {
    await admin();
    const plano = planClientImport(csv);
    if (!plano.ok) return { ok: false, error: plano.error };
    const { candidatos } = plano;
    const skipped = [...plano.skipped];

    // Quem já está na base, buscado de uma vez.
    const existentes = new Map<string, typeof users.$inferSelect>();
    for (const lote of chunk(candidatos.map((c) => c.phone), LOTE)) {
      const achados = await db.select().from(users).where(inArray(users.phone, lote));
      for (const u of achados) existentes.set(u.phone, u);
    }

    // E-mail tem índice único: um que já seja de outra conta não pode
    // entrar, senão o INSERT do lote inteiro falha.
    const emails = candidatos.map((c) => c.email).filter((e): e is string => !!e);
    const donoDoEmail = new Map<string, number>();
    for (const lote of chunk(emails, LOTE)) {
      const achados = await db
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(inArray(users.email, lote));
      for (const u of achados) if (u.email) donoDoEmail.set(u.email, u.id);
    }

    // Quem já está na base com número reservado: serve para continuar a
    // numeração e, pelo nome, para reimportar a mesma planilha não criar
    // um segundo cadastro vazio da mesma pessoa (sem telefone, o nome é a
    // única chave que existe).
    const jaPendentes = await db
      .select({ name: users.name, phone: users.phone })
      .from(users)
      .where(like(users.phone, "00%"));
    const reservados = jaPendentes.map((u) => u.phone);
    const nomesPendentes = new Set(jaPendentes.map((u) => chaveNome(u.name)));

    const novos: { name: string; phone: string; email: string | null }[] = [];
    let naoEntraram = 0;
    const atualizar: { id: number; name: string; email: string | null }[] = [];

    for (const c of candidatos) {
      if (c.pendente) {
        // Já entrou numa importação anterior e continua esperando telefone:
        // criar de novo só daria trabalho de apagar depois.
        if (nomesPendentes.has(chaveNome(c.name))) {
          skipped.push(`${c.name} — já está na base esperando telefone`);
          continue;
        }
        const phone = nextPlaceholderPhone(reservados);
        reservados.push(phone);
        nomesPendentes.add(chaveNome(c.name));
        // Sem telefone, o e-mail costuma ser o único contato que sobrou:
        // entra junto, se nenhuma outra conta já usa.
        const emailPendente = c.email && !donoDoEmail.has(c.email) ? c.email : null;
        novos.push({ name: c.name, phone, email: emailPendente });
        continue;
      }
      const atual = existentes.get(c.phone);
      const dono = c.email ? donoDoEmail.get(c.email) : undefined;
      const emailLivre = !dono || dono === atual?.id;
      if (c.email && !emailLivre) {
        skipped.push(`${c.name} — e-mail ${c.email} já é de outra conta; importado sem e-mail`);
      }
      const email = emailLivre ? c.email : null;

      if (!atual) {
        novos.push({ name: c.name, phone: c.phone, email });
        continue;
      }
      // Conta com senha é de alguém que já usa o sistema: não se mexe.
      if (atual.passwordHash) continue;
      const precisaNome = atual.name !== c.name;
      const precisaEmail = !!email && !atual.email;
      if (precisaNome || precisaEmail) {
        atualizar.push({ id: atual.id, name: c.name, email: precisaEmail ? email : null });
      }
    }

    // Um lote que quebra não pode derrubar a importação inteira: o que já
    // entrou fica, e o que caiu vira aviso com nome e motivo. Em cima de
    // novecentas linhas, uma linha estranha não pode custar a base toda.
    for (const lote of chunk(novos, LOTE)) {
      try {
        await db.insert(users).values(
          lote.map((n) => ({
            name: n.name,
            phone: n.phone,
            email: n.email,
            role: "CLIENT" as const,
          }))
        );
      } catch {
        // Cai para linha a linha só neste lote, para isolar a que falhou.
        for (const n of lote) {
          try {
            await db.insert(users).values({
              name: n.name,
              phone: n.phone,
              email: n.email,
              role: "CLIENT" as const,
            });
          } catch (e) {
            skipped.push(
              `${n.name} — não entrou (${dbErrorMessage(e) ?? "erro no banco"})`
            );
            naoEntraram++;
          }
        }
      }
    }
    for (const u of atualizar) {
      await db
        .update(users)
        .set({ name: u.name, ...(u.email ? { email: u.email } : {}) })
        .where(eq(users.id, u.id));
    }

    const criados = novos.length - naoEntraram;
    const pendentes = novos.filter((n) => isPlaceholderPhone(n.phone)).length;
    const partes = [`${criados} cliente(s) novo(s)`];
    if (atualizar.length) partes.push(`${atualizar.length} atualizado(s)`);
    if (pendentes) partes.push(`${pendentes} sem telefone, para completar`);
    if (skipped.length) partes.push(`${skipped.length} aviso(s)`);
    return {
      ...done(partes.join(", ") + "."),
      criados,
      atualizados: atualizar.length,
      skipped,
    };
  } catch (e) {
    return fail(e);
  }
}

export async function saveShopInfo(input: {
  shopName: string;
  shopUnit: string;
  shopPhone: string;
  shopAddress: string;
  shopInstagram: string;
  shopHoursLabel: string;
}): Promise<Result> {
  try {
    await admin();
    // Instagram colado como link de compartilhar ("https://www.instagram.com/
    // perfil?igsh=…") vira só o @perfil — o link passava das 80 letras da
    // coluna e derrubava o salvamento inteiro com erro genérico.
    let instagram = input.shopInstagram.trim();
    const doLink = instagram.match(/instagram\.com\/([A-Za-z0-9._]+)/i);
    if (doLink) instagram = `@${doLink[1]}`;
    const campos: [string, string, number][] = [
      ["Nome", input.shopName.trim(), 120],
      ["Unidade", input.shopUnit.trim(), 80],
      ["WhatsApp", input.shopPhone.trim(), 20],
      ["Endereço", input.shopAddress.trim(), 200],
      ["Instagram", instagram, 80],
      ["Horário exibido", input.shopHoursLabel.trim(), 80],
    ];
    const grande = campos.find(([, v, max]) => v.length > max);
    if (grande) {
      return { ok: false, error: `${grande[0]}: no máximo ${grande[2]} caracteres.` };
    }
    if (input.shopPhone.trim() && !isValidPhone(input.shopPhone)) {
      return { ok: false, error: "WhatsApp da barbearia inválido — use DDD + número." };
    }
    await db
      .update(settingsTable)
      .set({
        shopName: input.shopName.trim() || "Bryan Wesley Barbearia",
        shopUnit: input.shopUnit.trim(),
        shopPhone: input.shopPhone.trim(),
        shopAddress: input.shopAddress.trim(),
        shopInstagram: instagram,
        shopHoursLabel: input.shopHoursLabel.trim(),
      })
      .where(eq(settingsTable.id, 1));
    return done("Dados da barbearia salvos.");
  } catch (e) {
    return fail(e);
  }
}

// ───────────────────────── Notificações ─────────────────────────

export async function resendNotification(id: number): Promise<Result> {
  try {
    await admin();
    const r = await retryNotification(id);
    if (!r.ok) return { ok: false, error: r.motivo };
    return done("Mensagem recolocada na fila.");
  } catch (e) {
    return fail(e);
  }
}

/** Tira uma mensagem da fila (não sai nunca). */
export async function discardNotification(id: number): Promise<Result> {
  try {
    await admin();
    await discardNotificationRow(id);
    return done("Mensagem descartada.");
  } catch (e) {
    return fail(e);
  }
}

/** Dispara a fila na hora, sem esperar o cron. */
/**
 * "Enviar agora" da tela de mensagens.
 *
 * Passa pela mesma trava da varredura automática: o laço próprio daqui
 * mandava a mesma mensagem duas vezes quando o heartbeat de outra aba
 * entregava ao mesmo tempo. A janela é curta (5s) só para excluir a
 * corrida — com os 10 minutos da varredura, o botão viraria um nada.
 */
export async function flushNotifications(): Promise<Result> {
  try {
    await admin();
    // Os avisos no celular saem daqui mesmo, com ou sem WhatsApp: o botão
    // conta todos os prontos, então todos têm que sair.
    const push = await despacharPush(50);
    const pushTxt = push.enviadas ? ` ${push.enviadas} aviso(s) no celular enviado(s).` : "";
    if (!process.env.WHATSAPP_PROVIDER && (await pontePareada())) {
      // Pela ponte, quem manda é o servidor da barbearia: o painel aberto
      // já faz ele perguntar a cada 3 segundos.
      await painelAberto();
      return done(`O servidor do WhatsApp manda a fila nos próximos segundos.${pushTxt}`);
    }
    if (!isWhatsappConfigured()) {
      const fila = await pendingNotifications(50);
      if (fila.length === 0 && push.enviadas > 0) return done(pushTxt.trim());
      return {
        ok: false,
        error: `WhatsApp não configurado. ${fila.length} mensagem(ns) aguardando na fila.${pushTxt}`,
      };
    }
    const vez = await claimDispatchSlot(5_000);
    if (!vez) {
      return {
        ok: false,
        error: "Uma varredura já está rodando agora. Tente de novo em alguns segundos.",
      };
    }
    const r = await runDispatch(50);
    if (r.desconectado) {
      return {
        ok: false,
        error: `O WhatsApp não está conectado — conecte em "WhatsApp da barbearia", aqui em cima. ${r.pendentes} mensagem(ns) aguardando.`,
      };
    }
    const partes = [`${r.enviadas} mensagem(ns) enviada(s)`];
    const avisos = push.enviadas + r.push.enviadas;
    if (avisos) partes.push(`${avisos} aviso(s) no celular`);
    if (r.falhas) partes.push(`${r.falhas} falha(s)`);
    if (r.descartadas) partes.push(`${r.descartadas} vencida(s) descartada(s)`);
    if (r.interrompida) partes.push("o resto da fila sai na próxima varredura");
    if (r.enviadas === 0 && r.falhas === 0 && r.pendentes === 0) {
      // Fila só com lembrete do futuro: "0 enviada(s)" parecia erro.
      partes.push("nada com hora marcada para agora");
    }
    return done(partes.join(" · ") + ".");
  } catch (e) {
    return fail(e);
  }
}

// ───────────────────────── Cobrança ─────────────────────────

export type ChargeActionResult =
  | { ok: true; url: string }
  | { ok: false; error: string };

/** Gera o link de pagamento do próximo ciclo da assinatura. */
export async function createSubscriptionCharge(
  userId: number
): Promise<ChargeActionResult> {
  try {
    await admin();
    const sub = await db.query.subscriptions.findFirst({
      where: eq(subscriptions.userId, userId),
      orderBy: (s, { desc }) => [desc(s.startedAt)],
    });
    if (!sub) return { ok: false, error: "Cliente sem assinatura." };
    const res = await chargeSubscription(userId, sub.cycle);
    if (!res.ok) {
      return {
        ok: false,
        error: res.precisaCpf
          ? "Esse cliente ainda não tem CPF, e o Asaas exige. Abra a ficha dele, toque em Editar e preencha o CPF."
          : res.error,
      };
    }
    revalidatePath("/admin/clientes");
    return { ok: true, url: res.url };
  } catch (e) {
    const r = fail(e);
    return { ok: false, error: r.ok ? "Erro" : r.error };
  }
}

// ───────────────────────── Solicitações de plano ─────────────────────────

/** Aceita o pedido feito pelo cliente no site e ativa a assinatura. */
export async function acceptPlanRequest(requestId: number): Promise<Result> {
  try {
    await admin();
    const req = await db.query.planRequests.findFirst({
      where: eq(planRequests.id, requestId),
    });
    if (!req) return { ok: false, error: "Solicitação não encontrada." };

    // Reserva o pedido antes de ativar: dois toques (ou uma aba antiga em
    // outro aparelho) recomeçavam o ciclo de quem já estava ativo.
    const [reserva] = await db
      .update(planRequests)
      .set({ status: "ATENDIDA" })
      .where(and(eq(planRequests.id, requestId), eq(planRequests.status, "ABERTA")));
    if (reserva.affectedRows === 0) {
      return { ok: false, error: "Esse pedido já foi resolvido. Recarregue a página." };
    }

    const r = await subscribeClient({
      userId: req.userId,
      planId: req.planId,
      cycle: req.cycle,
    });
    if (!r.ok) {
      await db.update(planRequests).set({ status: "ABERTA" }).where(eq(planRequests.id, requestId));
      return r;
    }
    return done("Assinatura ativada.");
  } catch (e) {
    return fail(e);
  }
}

export async function rejectPlanRequest(requestId: number): Promise<Result> {
  try {
    await admin();
    // Só arquiva o que ainda está aberto: uma aba antiga transformava em
    // "recusado" o pedido que outra pessoa já tinha atendido.
    const [res] = await db
      .update(planRequests)
      .set({ status: "RECUSADA" })
      .where(and(eq(planRequests.id, requestId), eq(planRequests.status, "ABERTA")));
    if (res.affectedRows === 0) {
      return { ok: false, error: "Esse pedido já foi resolvido. Atualize a página." };
    }
    return done("Solicitação arquivada.");
  } catch (e) {
    return fail(e);
  }
}

/**
 * Troca os serviços de um atendimento em aberto (o cliente pediu barba
 * junto com o corte). O horário de início não muda.
 */
export async function editarServicos(input: {
  appointmentId: number;
  serviceIds: number[];
}): Promise<Result> {
  try {
    await admin();
    const appt = await updateAppointmentServices(input);
    return done(
      appt.kind === "ASSINANTE"
        ? "Serviços atualizados — incluso no plano."
        : `Serviços atualizados — ${formatBRL(appt.totalCents)}.`
    );
  } catch (e) {
    if (e instanceof BookingError) return { ok: false, error: e.message };
    return fail(e);
  }
}

// ───────────────────────── Remarcar pelo admin ─────────────────────────

export async function adminReschedule(input: {
  appointmentId: number;
  dateKey: string;
  time: string;
  barberId: number | null;
}): Promise<Result> {
  try {
    const session = await admin();
    await rescheduleBooking({ ...input, autorUserId: session.id });
    return done("Horário remarcado.");
  } catch (e) {
    return fail(e);
  }
}

// ───────────────────── WhatsApp (WAHA) ─────────────────────

/**
 * "Conectar" do painel: cria (ou acerta) a sessão no WAHA já apontando o
 * webhook para este site e liga. Pode apertar de novo sem medo — é o
 * mesmo botão que conserta um webhook apontado para o lugar errado.
 */
export async function conectarWhatsapp(): Promise<Result> {
  try {
    await admin();
    if (await pontePareada()) {
      await enviarComando({ tipo: "conectar" });
      await painelAberto();
      return done("Pedido enviado ao servidor. O QR code aparece aqui em alguns segundos.");
    }
    if (!wahaConfigurado()) {
      return { ok: false, error: "Configure WAHA_URL e WAHA_API_KEY na Vercel primeiro." };
    }
    if (!process.env.WAHA_HMAC_KEY) {
      return { ok: false, error: "Falta WAHA_HMAC_KEY na Vercel — sem ela o site recusa as mensagens." };
    }
    const r = await wahaConectar(`${publicBaseUrl()}/api/whatsapp/waha`);
    if (!r.ok) return { ok: false, error: `O WAHA não aceitou: ${r.erro}` };
    return done("Pronto. Se aparecer o QR code, é só escanear com o WhatsApp da barbearia.");
  } catch (e) {
    return fail(e);
  }
}

/** Código de 8 letras para conectar sem escanear (painel aberto no próprio celular). */
export async function codigoDoWhatsapp(
  fone: string
): Promise<{ ok: true; codigo: string | null } | { ok: false; error: string }> {
  try {
    await admin();
    if (!isValidPhone(fone)) return { ok: false, error: "Digite o número do WhatsApp da barbearia, com DDD." };
    if (await pontePareada()) {
      // Pela ponte, o código volta no próximo sinal e aparece no painel.
      await enviarComando({ tipo: "codigo", fone: normalizePhone(fone) });
      await painelAberto();
      return { ok: true, codigo: null };
    }
    const r = await wahaCodigoDePareamento(normalizePhone(fone));
    if (r.codigo === null) {
      return { ok: false, error: `Não deu para gerar o código (${r.erro}). Use o QR code.` };
    }
    return { ok: true, codigo: r.codigo };
  } catch (e) {
    const r = fail(e);
    return r.ok ? { ok: false, error: "Não foi possível concluir." } : r;
  }
}

/** Devolve a conversa ao atendente antes de a pausa acabar. */
export async function retomarConversaWhatsapp(fone: string): Promise<Result> {
  try {
    await admin();
    await retomarAtendente(fone);
    return done("O atendente voltou a responder essa conversa.");
  } catch (e) {
    return fail(e);
  }
}

/**
 * O comando que instala o WhatsApp num servidor: leva um código de uso
 * único (30 minutos) que o instalador troca pelo segredo da ponte.
 */
export async function gerarComandoDaPonte(): Promise<
  { ok: true; comando: string; expira: string } | { ok: false; error: string }
> {
  try {
    await admin();
    const { codigo, expira } = await novoCodigoDeInstalacao();
    await painelAberto();
    const site = publicBaseUrl().replace(/\/+$/, "");
    return {
      ok: true,
      comando: `curl -fsSL ${site}/whatsapp/instalar.sh | sudo bash -s -- ${site} ${codigo}`,
      expira: expira.toISOString(),
    };
  } catch (e) {
    const r = fail(e);
    return r.ok ? { ok: false, error: "Não foi possível concluir." } : r;
  }
}

/** Desconecta o número do WhatsApp no servidor (para trocar de número). */
export async function desconectarNumeroWhatsapp(): Promise<Result> {
  try {
    await admin();
    if (!(await enviarComando({ tipo: "sair" }))) {
      return { ok: false, error: "Não há servidor do WhatsApp instalado." };
    }
    await painelAberto();
    return done("Pedido enviado. Em alguns segundos o número é desconectado.");
  } catch (e) {
    return fail(e);
  }
}

/** Desliga o servidor instalado: ele para de valer até instalar de novo. */
export async function desligarServidorWhatsapp(): Promise<Result> {
  try {
    await admin();
    await desligarPonte();
    return done("Servidor desligado. Para voltar, gere um novo comando de instalação.");
  } catch (e) {
    return fail(e);
  }
}


/**
 * Libera (ou tira) atendimentos extras do plano para um membro: o cara
 * pagou a mais e ganhou mais 12 cortes, por exemplo. Eles valem quando o
 * limite do mês acaba e não vencem. Tirar nunca deixa abaixo do que ele
 * já usou.
 */
export async function ajustarExtras(userId: number, quantidade: number): Promise<Result> {
  try {
    await admin();
    if (!Number.isInteger(quantidade) || quantidade === 0 || Math.abs(quantidade) > 500) {
      return { ok: false, error: "Informe quantos atendimentos (de 1 a 500)." };
    }
    const u = await db.query.users.findFirst({ where: eq(users.id, userId) });
    if (!u) return { ok: false, error: "Cliente não encontrado." };
    // Usados de verdade (contagem crua): o saldo mostrado nunca fica
    // negativo e escondia um uso a mais.
    const [{ n }] = await db
      .select({ n: rawSql<number>`count(*)` })
      .from(appointments)
      .where(and(eq(appointments.clientUserId, userId), eq(appointments.extraCredit, true), ne(appointments.status, "CANCELADO")));
    const usados = Number(n);
    // Soma no banco (dois cliques ao mesmo tempo não perdem um) e, ao
    // tirar, nunca abaixo do que já foi usado.
    const [upd] = await db
      .update(users)
      .set({ extraVisits: rawSql`greatest(${users.extraVisits} + ${quantidade}, ${usados})` })
      .where(and(eq(users.id, userId), quantidade < 0 ? rawSql`${users.extraVisits} > ${usados}` : undefined));
    if (upd.affectedRows === 0) {
      return { ok: false, error: "Não há extras sobrando para tirar." };
    }
    const novo = (await db.query.users.findFirst({ where: eq(users.id, userId), columns: { extraVisits: true } }))?.extraVisits ?? 0;
    revalidatePath("/admin/clube");
    revalidatePath(`/admin/clientes/${userId}`);
    revalidatePath("/cliente");
    const restam = novo - usados;
    return {
      ok: true,
      message:
        quantidade > 0
          ? `${quantidade} atendimento(s) extra(s) liberado(s). ${u.name.split(" ")[0]} tem ${restam} sobrando.`
          : `Extras ajustados. Sobram ${restam}.`,
    };
  } catch (e) {
    return fail(e);
  }
}


/**
 * Muda o vencimento ("pago até") e/ou a forma da cobrança automática de
 * um membro ativo. Não cobra nada na hora: a mensalidade sai sozinha 3
 * dias antes da data.
 */
export async function ajustarCobrancaDoPlano(input: {
  userId: number;
  vencimento?: string;
  forma?: "PIX" | "CARTAO";
}): Promise<Result> {
  try {
    await admin();
    const sub = await db.query.subscriptions.findFirst({
      where: and(eq(subscriptions.userId, input.userId), inArray(subscriptions.status, ["ATIVA", "INADIMPLENTE"])),
      orderBy: (s, { desc }) => [desc(s.startedAt)],
    });
    if (!sub) return { ok: false, error: "Esse cliente não tem plano em aberto." };
    const novoVenc = input.vencimento ? fimDoDia(input.vencimento) : null;
    if (input.vencimento && !novoVenc) return { ok: false, error: "Escolha uma data a partir de amanhã." };
    const trocouForma = !!input.forma && input.forma !== (sub.billingPref ?? "PIX");
    // Data ou forma mudaram: o que estava em aberto ou programado sai, e a
    // cobrança nova é gerada perto da data certa.
    if (novoVenc || trocouForma) {
      if (sub.asaasSubscriptionId) {
        const parou = await encerrarCartaoRecorrente(input.userId);
        if (!parou.ok) return { ok: false, error: parou.error };
      }
      await cancelarCobrancasDoPlano(input.userId);
    }
    await db
      .update(subscriptions)
      .set({
        ...(novoVenc ? { renewsAt: novoVenc, status: "ATIVA" as const } : {}),
        ...(input.forma ? { billingPref: input.forma } : {}),
      })
      .where(eq(subscriptions.id, sub.id));
    revalidatePath(`/admin/clientes/${input.userId}`);
    revalidatePath("/admin/clube");
    revalidatePath("/cliente");
    const venc = utcToShopParts(novoVenc ?? sub.renewsAt).dateKey;
    return done(
      `Pronto. Próxima cobrança (${(input.forma ?? sub.billingPref ?? "PIX") === "CARTAO" ? "cartão automático" : "Pix"}) vence em ${venc.slice(8, 10)}/${venc.slice(5, 7)} e sai sozinha 3 dias antes.`
    );
  } catch (e) {
    return fail(e);
  }
}


/**
 * Link para o cliente criar a senha nova (vale 24 h, uma vez só). O admin
 * manda pelo WhatsApp da barbearia.
 */
export async function gerarLinkNovaSenha(userId: number): Promise<
  { ok: true; url: string; whatsapp: string | null } | { ok: false; error: string }
> {
  try {
    await admin();
    const r = await gerarLinkDeSenha(userId);
    if (!r) return { ok: false, error: "Cliente não encontrado ou desativado." };
    revalidatePath("/admin");
    revalidatePath(`/admin/clientes/${userId}`);
    const fone = normalizePhone(r.phone);
    const whatsapp =
      fone.length >= 10 && !isPlaceholderPhone(fone)
        ? `https://wa.me/55${fone}?text=${encodeURIComponent(r.texto)}`
        : null;
    return { ok: true, url: r.url, whatsapp };
  } catch (e) {
    const f = fail(e);
    return { ok: false, error: f.ok ? "Erro" : f.error };
  }
}

/**
 * Horário de almoço de um profissional (minutos do dia). Vale todo dia de
 * trabalho dele: a agenda não oferece esse intervalo para ninguém marcar.
 * Os dois nulos tiram o almoço.
 */
export async function setBarberLunch(input: {
  barberId: number;
  inicio: number | null;
  fim: number | null;
}): Promise<Result> {
  try {
    await admin();
    const semAlmoco = input.inicio === null || input.fim === null;
    if (!semAlmoco) {
      if (
        !Number.isInteger(input.inicio) || !Number.isInteger(input.fim) ||
        input.inicio! < 0 || input.fim! > 24 * 60 || input.fim! <= input.inicio!
      ) {
        return { ok: false, error: "O fim do almoço precisa ser depois do início." };
      }
      if (input.fim! - input.inicio! > 4 * 60) {
        return { ok: false, error: "Almoço de no máximo 4 horas. Para mais, use folga ou bloqueio." };
      }
    }
    await db
      .update(barbers)
      .set({ lunchStart: semAlmoco ? null : input.inicio, lunchEnd: semAlmoco ? null : input.fim })
      .where(eq(barbers.id, input.barberId));
    revalidatePath("/admin/equipe");
    revalidatePath("/admin/agenda");
    revalidatePath("/barbeiro");
    if (semAlmoco) return done("Almoço removido.");
    // Quem já estava marcado no horário do almoço continua: o dono decide.
    const fora = await marcadosFora(input.barberId, (_d, ini, fim) => ini < input.fim! && fim > input.inicio!).catch(() => 0);
    return done(
      `Almoço salvo: a agenda bloqueia esse horário todo dia de trabalho.${
        fora > 0 ? ` Atenção: ${fora} atendimento(s) já marcado(s) no horário do almoço continuam de pé — remarque pela Agenda se precisar.` : ""
      }`
    );
  } catch (e) {
    return fail(e);
  }
}


/** Salão: o cliente preferiu outro barbeiro (mesmo horário). */
export async function trocarBarbeiro(input: { appointmentId: number; barberId: number }): Promise<Result> {
  try {
    await admin();
    const { trocarBarbeiroDoAtendimento } = await import("@/lib/appointments");
    const r = await trocarBarbeiroDoAtendimento(input.appointmentId, input.barberId);
    revalidatePath("/admin/salao");
    return done(`Atendimento passado para ${r.barbeiro}`);
  } catch (e) {
    return fail(e);
  }
}


/**
 * Clube VIP: o membro pagou a mensalidade por fora (dinheiro, Pix na chave
 * ou maquininha). Registra o recebimento e renova o plano de uma vez — o
 * "Renovar" estendia o plano mas não deixava o pagamento anotado.
 */
export async function darBaixaMensalidade(input: {
  userId: number;
  forma: "DINHEIRO" | "PIX_BALCAO" | "CARTAO_BALCAO";
}): Promise<Result> {
  try {
    await admin();
    if (!["DINHEIRO", "PIX_BALCAO", "CARTAO_BALCAO"].includes(input.forma)) {
      return { ok: false, error: "Escolha como o cliente pagou." };
    }
    const current = await db.query.subscriptions.findFirst({
      where: and(eq(subscriptions.userId, input.userId), inArray(subscriptions.status, ["ATIVA", "INADIMPLENTE"])),
      orderBy: (s, { desc }) => [desc(s.startedAt)],
    });
    if (!current) return { ok: false, error: "Esse cliente não tem assinatura." };
    const plano = await db.query.plans.findFirst({ where: eq(plans.id, current.planId) });
    if (!plano) return { ok: false, error: "Plano não encontrado." };
    const meses = current.cycle === "ANUAL" ? 12 : 1;
    const amountCents = (current.cycle === "ANUAL" ? plano.annualPriceCents : plano.priceCents) * meses;

    // A mensalidade em aberto no Asaas sai: senão ficaria atrasada lá
    // mesmo com o mês pago aqui.
    await cancelarCobrancasDoPlano(input.userId);
    if (current.asaasSubscriptionId) {
      const { cobrancasDaAssinatura, apagarCobranca } = await import("@/lib/providers/asaas");
      const lista = await cobrancasDaAssinatura(current.asaasSubscriptionId).catch(() => null);
      for (const c of lista?.ok ? lista.data.data ?? [] : []) {
        if (c.status === "OVERDUE" && !c.deleted) await apagarCobranca(c.id).catch(() => null);
      }
    }
    // Só quem der a baixa estende: dois toques seguidos não dão dois meses.
    const [upd] = await db
      .update(subscriptions)
      .set({ status: "ATIVA", renewsAt: nextRenewal(current.renewsAt, current.cycle), canceledAt: null })
      .where(and(eq(subscriptions.id, current.id), eq(subscriptions.renewsAt, current.renewsAt)));
    if (upd.affectedRows === 0) return { ok: false, error: "Essa mensalidade acabou de receber baixa. Atualize a tela." };
    await db.insert(payments).values({
      orderNsu: `bx${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`,
      userId: input.userId,
      subscriptionId: current.id,
      kind: "ASSINATURA",
      cycle: current.cycle,
      planId: plano.id,
      amountCents,
      description: `Mensalidade recebida no balcão · ${plano.name}`.slice(0, 160),
      status: "PAGO",
      provider: "balcao",
      slug: input.forma,
      paidAt: new Date(),
    });
    await db
      .update(planRequests)
      .set({ status: "ATENDIDA" })
      .where(and(eq(planRequests.userId, input.userId), eq(planRequests.status, "ABERTA")));
    await avisarPlanoAtivado({ userId: input.userId, planId: current.planId, renovacao: true });
    revalidatePath("/admin/clube");
    return done("Baixa registrada. Plano renovado.");
  } catch (e) {
    return fail(e);
  }
}


/** Fim do mês: o dono pagou a comissão do barbeiro (o saldo dele desce). */
export async function registrarPagamentoBarbeiro(input: {
  barberId: number;
  valorCents: number;
  obs?: string;
  /** PAGAMENTO (padrão), GUARDAR no cofrinho ou RETIRAR do cofrinho. */
  tipo?: "PAGAMENTO" | "GUARDAR" | "RETIRAR";
  /** Mês a que se refere (AAAA-MM): este ou o anterior. */
  referencia?: string;
}): Promise<Result> {
  try {
    const session = await admin();
    const tipo = input.tipo ?? "PAGAMENTO";
    const { mesDaLoja } = await import("@/lib/reports");
    const agora = mesDaLoja();
    const [ano, mes] = agora.split("-").map(Number);
    const anterior = mes === 1 ? `${ano - 1}-12` : `${ano}-${String(mes - 1).padStart(2, "0")}`;
    const referencia = input.referencia ?? agora;
    if (referencia !== agora && referencia !== anterior) {
      return { ok: false, error: "Escolha o mês: este ou o anterior." };
    }
    if (!["PAGAMENTO", "GUARDAR", "RETIRAR"].includes(tipo)) return { ok: false, error: "Escolha o que fazer." };
    const valor = Math.round(Number(input.valorCents));
    if (!Number.isFinite(valor) || valor <= 0 || valor > 100_000_00) {
      return { ok: false, error: "Informe o valor (até R$ 100.000)." };
    }
    const barber = await db.query.barbers.findFirst({ where: eq(barbers.id, input.barberId) });
    if (!barber) return { ok: false, error: "Barbeiro não encontrado." };
    // Guardar sai do "a receber" e retirar sai do cofrinho: nenhum dos
    // dois pode passar do que existe (pagar direto pode, vira adiantamento).
    if (tipo !== "PAGAMENTO") {
      const { saldoDoBarbeiro } = await import("@/lib/reports");
      const conta = await saldoDoBarbeiro(barber.id);
      if (tipo === "GUARDAR" && valor > conta.saldoCents) {
        return { ok: false, error: `Só dá para guardar o que ele tem a receber (${formatBRL(Math.max(0, conta.saldoCents))}).` };
      }
      if (tipo === "RETIRAR" && valor > conta.cofrinhoCents) {
        return { ok: false, error: `O cofrinho dele tem ${formatBRL(conta.cofrinhoCents)}.` };
      }
    }
    await db.insert(barberPayouts).values({
      barberId: barber.id,
      amountCents: valor,
      tipo,
      referencia,
      note: (input.obs ?? "").trim().slice(0, 160) || null,
      paidAt: new Date(),
      createdBy: session.id,
    });
    revalidatePath("/admin/relatorios");
    revalidatePath("/barbeiro");
    const feito =
      tipo === "GUARDAR"
        ? `${formatBRL(valor)} guardados no cofrinho de ${barber.shortName}.`
        : tipo === "RETIRAR"
          ? `${formatBRL(valor)} pagos do cofrinho de ${barber.shortName}.`
          : `Pagamento de ${formatBRL(valor)} para ${barber.shortName} registrado.`;
    return { ok: true, message: feito };
  } catch (e) {
    return fail(e);
  }
}

/** Lançou o pagamento errado: apaga para registrar de novo. */
export async function desfazerPagamentoBarbeiro(id: number): Promise<Result> {
  try {
    await admin();
    const mov = await db.query.barberPayouts.findFirst({ where: eq(barberPayouts.id, id) });
    if (!mov) return { ok: false, error: "Esse lançamento já tinha saído." };
    // Desfazer um "guardar" já gasto deixaria o cofrinho negativo.
    if (mov.tipo === "GUARDAR") {
      const { saldoDoBarbeiro } = await import("@/lib/reports");
      const conta = await saldoDoBarbeiro(mov.barberId);
      if (conta.cofrinhoCents - mov.amountCents < 0) {
        return { ok: false, error: "Parte desse valor já foi paga do cofrinho. Desfaça antes o pagamento do cofrinho." };
      }
    }
    const [r] = await db.delete(barberPayouts).where(eq(barberPayouts.id, id));
    if (r.affectedRows === 0) return { ok: false, error: "Esse lançamento já tinha saído." };
    revalidatePath("/admin/relatorios");
    revalidatePath("/barbeiro");
    return { ok: true, message: "Lançamento desfeito." };
  } catch (e) {
    return fail(e);
  }
}
