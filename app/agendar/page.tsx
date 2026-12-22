import { carregarRegras } from "@/lib/precos-server";
import Link from "next/link";
import { whatsappEnviando } from "@/lib/whatsapp-status";
import { ArrowLeft, Ban } from "lucide-react";
import { eq } from "drizzle-orm";
import { Background } from "@/components/Background";
import { BottomNav } from "@/components/BottomNav";
import { Logo } from "@/components/Logo";
import { db } from "@/db/client";
import { users } from "@/db/schema";
import { getSettings, listOpenDays } from "@/lib/schedule";
import { listServices, listPlans, listTeam, activeSubscription } from "@/lib/queries";
import { mensalidadeEmAtraso } from "@/lib/appointments";
import { getSession } from "@/lib/auth";
import { atendimentosDoPlanoNoMes, cicloPorAncora, saldoDeExtras, usoDoPlanoNoMes } from "@/lib/appointments";
import { formatPhone, normalizePhone } from "@/lib/phone";
import { BookingForm } from "./BookingForm";
import { isCobrancaOnline } from "@/lib/payments";
import { shopToday, utcToShopParts } from "@/lib/time";

// A agenda muda a todo instante — nada de cache.
export const dynamic = "force-dynamic";

export default async function Agendar({
  searchParams,
}: {
  // O link que a barbearia manda no WhatsApp já vem com os dados de quem
  // está conversando: ?nome=&fone=&servico=&dia=
  searchParams: { nome?: string; fone?: string; servico?: string; dia?: string };
}) {
  const session = await getSession();

  const [settings, services, team, plans, avisaPorWhatsapp, regras] = await Promise.all([
    getSettings(),
    listServices(),
    listTeam(),
    // Inclui os planos desativados: quem assinou um plano que saiu da
    // vitrine continua membro, e o servidor continua cobrindo os serviços
    // dele. Sem isso a tela cobrava o preço cheio de quem não ia pagar.
    listPlans({ todos: true }),
    whatsappEnviando(),
    carregarRegras(),
  ]);

  // Quem é da casa (admin, barbeiro) lança encaixe: vê mais dias à frente
  // e não esbarra na pausa da agenda pública.
  const daCasa = session?.role === "ADMIN" || session?.role === "BARBER";
  // Todos os dias abertos da janela que o dono definiu em Ajustes (eram só
  // os 10 primeiros, e uma janela de 30 dias não aparecia para o cliente).
  // A equipe vê pelo menos 3 semanas, para encaixes.
  const days = listOpenDays(settings, daCasa ? Math.max(21, settings.maxAdvanceDays) : settings.maxAdvanceDays);

  // Assinante ativo agenda pelo plano; os serviços cobertos saem sem preço.
  // Ciclo vencido não cobre, mesmo antes da rotina diária virar o status:
  // é a mesma regra do servidor, que cobraria o que a tela dizia incluso.
  const ativa = session?.role === "CLIENT" ? await activeSubscription(session.id) : null;
  // Mensalista com a mensalidade vencida não agenda até pagar (pedido do Bryan).
  const emAtraso = session?.role === "CLIENT" ? await mensalidadeEmAtraso(session.id) : null;
  const subscription = ativa && ativa.renewsAt.getTime() > Date.now() ? ativa : null;
  const plan = subscription
    ? plans.find((p) => p.id === subscription.planId) ?? null
    : null;

  // Cota do plano (ex.: Silver, 2 cortes/mês): quanto já foi usado em cada
  // mês da janela, para a tela não prometer "Incluso" além da cota.
  // Pedido do Bryan: o período conta do dia do pagamento (11 a 11), não do
  // mês do calendário. As chaves são o primeiro dia de cada período.
  const usoPorMes: Record<string, Record<number, number>> = {};
  // Limite de atendimentos do período do plano e os extras liberados.
  const atendimentosPorMes: Record<string, number> = {};
  // Dia da agenda → período a que pertence, e quando cada período renova.
  const cicloDoDia: Record<string, string> = {};
  const renovaPorCiclo: Record<string, string> = {};
  let extrasSaldo = 0;
  if (plan && session && subscription) {
    const comCota = plan.covers.filter((c) => c.quota !== null).map((c) => c.id);
    const ancora = utcToShopParts(subscription.renewsAt).dateKey;
    for (const d of days) {
      const c = cicloPorAncora(ancora, d.dateKey);
      cicloDoDia[d.dateKey] = c.inicioKey;
      if (renovaPorCiclo[c.inicioKey]) continue;
      renovaPorCiclo[c.inicioKey] = rotuloDia(c.fimKey);
      const uso = await usoDoPlanoNoMes(session.id, d.dateKey, comCota);
      usoPorMes[c.inicioKey] = Object.fromEntries(uso);
      atendimentosPorMes[c.inicioKey] = await atendimentosDoPlanoNoMes(session.id, d.dateKey);
    }
    extrasSaldo = await saldoDeExtras(session.id);
  }

  // Só o cliente logado tem os próprios dados preenchidos; barbeiro ou
  // admin fazendo um encaixe começam com o formulário vazio.
  const viewer =
    session?.role === "CLIENT"
      ? await db.query.users
        .findFirst({ where: eq(users.id, session.id) })
        .then((u) =>
          u ? { name: u.name, phone: formatPhone(u.phone), temCpf: !!u.cpf } : null
        )
    : null;

  // Pré-preenchimento do link do WhatsApp. Vale só o que veio na URL: o
  // telefone NÃO é consultado no banco, senão um link com o número de
  // outra pessoa revelaria o nome dela.
  const fonePre = normalizePhone(searchParams.fone ?? "");
  const prefill = {
    nome: (searchParams.nome ?? "").trim().slice(0, 80) || null,
    fone: fonePre.length >= 10 ? formatPhone(fonePre) : null,
    servicoId:
      services.find((s) => s.slug === (searchParams.servico ?? "").trim())?.id ??
      null,
    dia:
      searchParams.dia && days.some((d) => d.dateKey === searchParams.dia)
        ? searchParams.dia
        : null,
  };

  return (
    <>
      <Background />
      <TopBar planName={plan?.name} daCasa={daCasa} backHref={homeFor(session?.role ?? null)} />

      <main className="mx-auto max-w-5xl px-5 pb-28 pt-24 lg:px-8">
        <div className="mb-8">
          {/* A equipe lança o horário PARA o cliente: o texto de quem marca
              para si ("Sem cadastro, sem senha") não servia no balcão. */}
          <h1 className="font-display text-3xl text-white sm:text-4xl">
            {daCasa ? "Novo agendamento" : plan ? "Agendamento VIP" : "Agendamento Rápido"}
          </h1>
          <p className="mt-2 text-sm text-steel-400">
            {daCasa
              ? "Encaixe ou pedido pelo telefone: escolha o serviço, o barbeiro e o horário, e digite o nome e o WhatsApp do cliente."
              : plan
                ? `Seu ${plan.name} cobre os serviços marcados como inclusos.`
                : "Apenas nome e WhatsApp para confirmar. Sem cadastro, sem senha."}
          </p>
        </div>

        {!settings.acceptingBookings && daCasa && (
          <div className="mb-5 flex items-start gap-3 rounded-2xl border border-amber-400/30 bg-amber-400/10 px-4 py-3 text-sm text-amber-200">
            <Ban className="mt-0.5 h-4 w-4 flex-none" />
            <span>Agenda online pausada: só a equipe consegue lançar horários agora.</span>
          </div>
        )}

        {emAtraso && !daCasa ? (
          <div className="flex items-start gap-3 rounded-2xl border border-amber-400/30 bg-amber-400/10 px-4 py-4 text-sm text-amber-100">
            <Ban className="mt-0.5 h-5 w-5 flex-none" />
            <span>
              Sua mensalidade do clube venceu em {emAtraso}. Para voltar a agendar, pague a mensalidade na sua área
              (botão Pagar) ou fale com a barbearia.{" "}
              <a href="/cliente" className="font-semibold text-white underline underline-offset-4">Ir para minha área</a>
            </span>
          </div>
        ) : !settings.acceptingBookings && !daCasa ? (
          <div className="flex items-start gap-3 rounded-2xl border border-amber-400/30 bg-amber-400/10 px-4 py-4 text-sm text-amber-200">
            <Ban className="mt-0.5 h-5 w-5 flex-none" />
            <span>
              A agenda está temporariamente fechada para novos agendamentos.
              Fale com a barbearia pelo WhatsApp ou tente novamente mais tarde.
            </span>
          </div>
        ) : days.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-white/10 px-4 py-8 text-center text-sm text-steel-400">
            Nenhuma data disponível no momento.
          </p>
        ) : (
          <BookingForm
            services={services}
            regras={regras}
            team={team.map((b) => ({
              id: b.id,
              shortName: b.shortName,
              name: b.user.name,
            }))}
            days={days}
            plan={plan}
            usoPorMes={usoPorMes}
            atendimentosPorMes={atendimentosPorMes}
            extrasSaldo={extrasSaldo}
            barberPadrao={daCasa ? session?.barberId ?? null : null}
            daCasa={daCasa}
            hoje={shopToday()}
            viewer={viewer}
            prefill={prefill}
            minAdvanceHours={settings.minAdvanceHours}
            avisaPorWhatsapp={avisaPorWhatsapp}
            cobrancaOnline={isCobrancaOnline()}
            noiteMensalista={settings.memberNightFrom ?? null}
            descontoMensalista={settings.memberExtraDiscountPct ?? 0}
            cicloDoDia={cicloDoDia}
            renovaPorCiclo={renovaPorCiclo}
          />
        )}
      </main>

      <BottomNav active="inicio" role={session?.role ?? null} />
    </>
  );
}

/** "11 de janeiro" de um dia "AAAA-MM-DD". */
function rotuloDia(dateKey: string) {
  const MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
  return `${Number(dateKey.slice(8, 10))} de ${MESES[Number(dateKey.slice(5, 7)) - 1]}`;
}

/** Para onde o "voltar" leva: a casa de quem está logado. Mandar o
 * barbeiro para /cliente o jogava direto em "sem permissão". */
function homeFor(role: "ADMIN" | "BARBER" | "CLIENT" | null) {
  if (role === "ADMIN") return "/admin";
  if (role === "BARBER") return "/barbeiro";
  if (role === "CLIENT") return "/cliente";
  return "/";
}

function TopBar({
  planName,
  daCasa = false,
  backHref,
}: {
  planName?: string;
  daCasa?: boolean;
  backHref: string;
}) {
  return (
    <header className="fixed inset-x-0 top-0 z-50 border-b border-white/8 bg-ink-800">
      <div className="mx-auto flex h-16 max-w-5xl items-center justify-between gap-3 px-5 lg:px-8">
        <div className="flex min-w-0 items-center gap-2.5">
          <Link
            href={backHref}
            aria-label="Voltar"
            className="grid h-9 w-9 flex-none place-items-center rounded-xl border border-white/10 text-steel-300 transition-colors hover:border-electric/40 hover:text-white"
          >
            <ArrowLeft className="h-4 w-4" />
          </Link>
          <Link href="/" className="min-w-0">
            <Logo />
          </Link>
        </div>
        <span
          className={`label flex-none rounded-full px-3 py-2 ${
            planName
              ? "bg-royal-grad text-white"
              : "border border-electric/30 bg-electric/10 text-electric"
          }`}
        >
          {planName ? planName.replace("Plano ", "") : daCasa ? "Equipe" : "Sem cadastro"}
        </span>
      </div>
    </header>
  );
}
