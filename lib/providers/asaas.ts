// ───────────────────────────────────────────────────────────
// Asaas — cobranças (Pix, boleto ou cartão, à escolha do cliente na
// fatura do próprio Asaas).
//
// Configuração (variáveis de ambiente):
//   ASAAS_API_KEY        chave da API ($aact_prod_… ou $aact_hmlg_… no sandbox)
//   ASAAS_WEBHOOK_TOKEN  o "token de autenticação" cadastrado no webhook do
//                        Asaas; chega no cabeçalho asaas-access-token
//   ASAAS_API_URL        opcional; sem ela, a chave de sandbox (_hmlg_) vai
//                        para o sandbox e as outras para a produção
//
// Sem ASAAS_API_KEY o adaptador fica inerte: nada é cobrado e a ativação
// dos planos segue manual no painel.
// ───────────────────────────────────────────────────────────

const PRODUCAO = "https://api.asaas.com/v3";
const SANDBOX = "https://api-sandbox.asaas.com/v3";

export function isAsaasConfigured() {
  return Boolean(process.env.ASAAS_API_KEY);
}

function baseUrl() {
  if (process.env.ASAAS_API_URL) return process.env.ASAAS_API_URL.replace(/\/$/, "");
  return (process.env.ASAAS_API_KEY ?? "").includes("_hmlg_") ? SANDBOX : PRODUCAO;
}

type Resposta<T> = { ok: true; data: T } | { ok: false; error: string; status?: number };

async function chamar<T>(metodo: "GET" | "POST" | "DELETE", caminho: string, corpo?: unknown): Promise<Resposta<T>> {
  const chave = process.env.ASAAS_API_KEY;
  if (!chave) return { ok: false, error: "Asaas não configurado (ASAAS_API_KEY ausente)." };
  try {
    const res = await fetch(`${baseUrl()}${caminho}`, {
      method: metodo,
      headers: {
        access_token: chave,
        "Content-Type": "application/json",
        // O Asaas recusa chamadas sem User-Agent em contas novas.
        "User-Agent": "bryanwesley-barbearia",
      },
      body: corpo ? JSON.stringify(corpo) : undefined,
      cache: "no-store",
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const erros = Array.isArray(json.errors) ? (json.errors as { description?: string }[]) : [];
      const texto = erros.map((e) => e.description).filter(Boolean).join(" ");
      console.error("Asaas:", metodo, caminho, res.status, texto || json);
      return { ok: false, status: res.status, error: texto || `O Asaas recusou a cobrança (erro ${res.status}).` };
    }
    return { ok: true, data: json as T };
  } catch (e) {
    console.error("Asaas fora do ar:", e);
    return { ok: false, error: "Não deu para falar com o Asaas agora. Tente de novo em instantes." };
  }
}

export type AsaasCustomer = { id: string };

/** Cria o cliente no Asaas, ou atualiza o que já existe (nome, CPF, contato). */
export async function salvarCliente(input: {
  asaasId?: string | null;
  nome: string;
  cpf: string;
  telefone?: string | null;
  email?: string | null;
  referencia: string;
}): Promise<Resposta<AsaasCustomer>> {
  const telefone = (input.telefone ?? "").replace(/\D/g, "");
  const corpo = {
    name: input.nome,
    cpfCnpj: input.cpf,
    email: input.email || undefined,
    // Número reservado ("00…", cliente sem telefone) não vai.
    mobilePhone: telefone && !telefone.startsWith("00") ? telefone : undefined,
    externalReference: input.referencia,
    // O Asaas cobra R$ 0,99 por cobrança paga ("taxa de mensageria") pelos
    // avisos de e-mail/SMS que manda ao cliente. O app já mostra o Pix e
    // avisa no celular: os avisos do Asaas ficam desligados (pedido do
    // Bryan). Cliente que já existia é atualizado na próxima cobrança.
    notificationDisabled: true,
  };
  if (input.asaasId) {
    const r = await chamar<AsaasCustomer>("POST", `/customers/${encodeURIComponent(input.asaasId)}`, corpo);
    // Cliente apagado lá no Asaas: cria de novo.
    if (r.ok || r.status !== 404) return r;
  }
  return chamar<AsaasCustomer>("POST", "/customers", corpo);
}

export type AsaasPayment = {
  id: string;
  status: string;
  value: number;
  externalReference?: string | null;
  invoiceUrl?: string | null;
  transactionReceiptUrl?: string | null;
  deleted?: boolean;
  /** Cobrança gerada por uma assinatura do Asaas (cartão recorrente). */
  subscription?: string | null;
  /** Cobrança criada pelo pagamento de um QR estático (Pix sem CPF). */
  pixQrCodeId?: string | null;
};

/**
 * Cria uma cobrança. Sem `tipo`, o cliente escolhe Pix, boleto ou cartão
 * na fatura; com PIX ou CREDIT_CARD a fatura já abre nessa forma.
 */
export function criarCobranca(input: {
  cliente: string;
  valorCents: number;
  vencimento: string; // AAAA-MM-DD
  descricao: string;
  referencia: string;
  tipo?: "UNDEFINED" | "PIX" | "CREDIT_CARD";
}) {
  return chamar<AsaasPayment>("POST", "/payments", {
    customer: input.cliente,
    billingType: input.tipo ?? "UNDEFINED",
    value: Number((input.valorCents / 100).toFixed(2)),
    dueDate: input.vencimento,
    description: input.descricao.slice(0, 500),
    externalReference: input.referencia,
  });
}

export type AsaasPix = { encodedImage: string; payload: string; expirationDate?: string | null };

/** QR do Pix de uma cobrança (imagem em base64 e o "copia e cola"). */
export function pixDaCobranca(id: string) {
  return chamar<AsaasPix>("GET", `/payments/${encodeURIComponent(id)}/pixQrCode`);
}

/** Apaga uma cobrança ainda não paga (o cliente desistiu ou trocou a forma). */
export function apagarCobranca(id: string) {
  return chamar<{ deleted: boolean }>("DELETE", `/payments/${encodeURIComponent(id)}`);
}

/** Devolve ao cliente o valor de uma cobrança paga (estorno total). */
export function estornarCobranca(id: string, descricao: string) {
  return chamar<{ id: string; status: string }>("POST", `/payments/${encodeURIComponent(id)}/refund`, { description: descricao });
}

// ───────── Pix na hora, sem CPF (QR estático da chave da conta) ─────────

let chaveEmCache: string | null = null;

/** Uma chave Pix ativa da conta (o QR estático precisa dela). */
async function chavePixDaConta(): Promise<Resposta<string>> {
  if (chaveEmCache) return { ok: true, data: chaveEmCache };
  const r = await chamar<{ data: { key: string; status: string }[] }>("GET", "/pix/addressKeys?status=ACTIVE&limit=10");
  if (!r.ok) return r;
  const k = r.data.data?.find((x) => x.status === "ACTIVE")?.key ?? r.data.data?.[0]?.key;
  if (!k) return { ok: false, error: "A conta do Asaas não tem chave Pix ativa." };
  chaveEmCache = k;
  return { ok: true, data: k };
}

export type AsaasQrEstatico = { id: string; encodedImage: string; payload: string };

/**
 * QR do Pix com o valor, sem cliente e sem CPF. O pagamento vira uma
 * cobrança no Asaas (com o pixQrCodeId) e chega pelo webhook.
 */
export async function criarPixEstatico(input: {
  valorCents: number;
  descricao: string;
  referencia: string;
  expiraEmSegundos: number;
}): Promise<Resposta<AsaasQrEstatico>> {
  const chave = await chavePixDaConta();
  if (!chave.ok) return chave;
  return chamar<AsaasQrEstatico>("POST", "/pix/qrCodes/static", {
    addressKey: chave.data,
    description: input.descricao.slice(0, 140),
    value: Number((input.valorCents / 100).toFixed(2)),
    format: "ALL",
    expirationSeconds: input.expiraEmSegundos,
    allowsMultiplePayments: false,
    externalReference: input.referencia.slice(0, 100),
  });
}

/** Apaga um QR estático que não será mais usado. */
export function apagarPixEstatico(id: string) {
  return chamar<{ deleted: boolean }>("DELETE", `/pix/qrCodes/static/${encodeURIComponent(id)}`);
}

export type AsaasSubscription = { id: string; status?: string };

/**
 * Assinatura no cartão: o cliente informa o cartão na primeira fatura e o
 * Asaas cobra sozinho a cada ciclo, à vista (assinatura não parcela).
 */
export function criarAssinaturaCartao(input: {
  cliente: string;
  valorCents: number;
  ciclo: "MONTHLY" | "YEARLY";
  primeiroVencimento: string; // AAAA-MM-DD
  descricao: string;
  referencia: string;
}) {
  return chamar<AsaasSubscription>("POST", "/subscriptions", {
    customer: input.cliente,
    billingType: "CREDIT_CARD",
    value: Number((input.valorCents / 100).toFixed(2)),
    nextDueDate: input.primeiroVencimento,
    cycle: input.ciclo,
    description: input.descricao.slice(0, 500),
    externalReference: input.referencia,
  });
}

/** Cobranças de uma assinatura (a mais recente primeiro, na prática a 1ª). */
export function cobrancasDaAssinatura(id: string) {
  return chamar<{ data: AsaasPayment[] }>("GET", `/subscriptions/${encodeURIComponent(id)}/payments?limit=10`);
}

/** Encerra a assinatura no Asaas: o cartão não é mais cobrado. */
export function cancelarAssinaturaAsaas(id: string) {
  return chamar<{ deleted: boolean }>("DELETE", `/subscriptions/${encodeURIComponent(id)}`);
}

export function consultarCobranca(id: string) {
  return chamar<AsaasPayment>("GET", `/payments/${encodeURIComponent(id)}`);
}

/** Situações em que o dinheiro entrou (ou o cartão foi aprovado). */
export function cobrancaPaga(status: string) {
  return status === "RECEIVED" || status === "CONFIRMED" || status === "RECEIVED_IN_CASH";
}

// ───────── Conferência (manutenção): o que está em aberto no Asaas ─────────

export type AsaasPaymentListado = AsaasPayment & {
  customer: string;
  dueDate: string;
  dateCreated?: string;
  description?: string | null;
  billingType?: string;
};

/** Todas as cobranças de uma situação (PENDING, OVERDUE…), página a página. */
export async function listarCobrancas(status: string): Promise<Resposta<AsaasPaymentListado[]>> {
  const todas: AsaasPaymentListado[] = [];
  for (let offset = 0; offset < 2000; offset += 100) {
    const r = await chamar<{ data: AsaasPaymentListado[]; hasMore: boolean }>(
      "GET",
      `/payments?status=${encodeURIComponent(status)}&limit=100&offset=${offset}`
    );
    if (!r.ok) return r;
    todas.push(...(r.data.data ?? []));
    if (!r.data.hasMore) break;
  }
  return { ok: true, data: todas };
}

export type AsaasClienteListado = { id: string; name: string; notificationDisabled?: boolean };

/** Todos os clientes cadastrados no Asaas. */
export async function listarClientes(): Promise<Resposta<AsaasClienteListado[]>> {
  const todos: AsaasClienteListado[] = [];
  for (let offset = 0; offset < 5000; offset += 100) {
    const r = await chamar<{ data: AsaasClienteListado[]; hasMore: boolean }>("GET", `/customers?limit=100&offset=${offset}`);
    if (!r.ok) return r;
    todos.push(...(r.data.data ?? []));
    if (!r.data.hasMore) break;
  }
  return { ok: true, data: todos };
}

/** Desliga os avisos de e-mail/SMS do Asaas para um cliente já cadastrado. */
export function desligarAvisosDoCliente(id: string) {
  return chamar<AsaasClienteListado>("POST", `/customers/${encodeURIComponent(id)}`, { notificationDisabled: true });
}

/** Negativações (Serasa) abertas na conta. */
export function listarNegativacoes() {
  return chamar<{ data: { id: string; status: string; payment?: string }[]; totalCount?: number }>(
    "GET",
    "/paymentDunnings?limit=100"
  );
}

/** Leitura crua da API (manutenção): só GET e só caminhos da lista. */
export function consultarAsaas(caminho: string) {
  return chamar<unknown>("GET", caminho);
}
