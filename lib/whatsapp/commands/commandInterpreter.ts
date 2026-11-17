import { generateContentWithTaskRouting } from "../ai/geminiClient";
import { CREDIT_CARD_NAMES_TEXT } from "@/lib/creditCards/catalog";
import type { ShortTermMemorySnapshot } from "../utils/shortTermMemory";
import type { RecentTransactionReference } from "../utils/sessionManager";
import { getBrasiliaDate } from "../utils/brasiliaDate";
import { parseMoney } from "../utils/moneyParser";
import {
  buildLocalFallbackCommand,
  isSafeForLocalCreateFastPath,
} from "./localCommandFallback";
import { resolveFastRoute } from "./fastRouter";
import type {
  BFinanceAction,
  BFinanceCommand,
  BFinanceOperation,
  BFinancePaymentMethod,
  BFinancePeriodType,
  BFinanceResource,
  BFinanceTransactionType,
  BFinanceUpdateField,
  BFinanceUpdateReference,
} from "./types";

export type PendingClarificationContext = {
  originalMessage: string;
  question: string;
  command?: BFinanceCommand;
};

type InterpreterInput = {
  messageText: string;
  conversationHistory: string;
  shortTermMemory?: ShortTermMemorySnapshot | null;
  recentTransaction?: RecentTransactionReference | null;
  pendingClarification?: PendingClarificationContext | null;
  skipLocalFastPath?: boolean;
  currentDate?: Date;
  maxGenerationTimeMs?: number;
};

const ACTIONS = new Set<BFinanceAction>([
  "query",
  "create",
  "update",
  "delete",
  "pay",
  "help",
  "clarify",
]);

const RESOURCES = new Set<BFinanceResource>([
  "transaction",
  "card_transaction",
  "invoice",
  "bill",
  "investment",
  "summary",
  "settings",
]);

const OPERATIONS = new Set<BFinanceOperation>([
  "list",
  "total",
  "summary",
  "ranking",
  "detail",
  "mark_as_paid",
]);

const TRANSACTION_TYPES = new Set<BFinanceTransactionType>([
  "expense",
  "income",
  "all",
]);

const PERIOD_TYPES = new Set<BFinancePeriodType>([
  "all",
  "today",
  "yesterday",
  "current_week",
  "last_week",
  "next_week",
  "current_month",
  "last_month",
  "current_year",
  "last_year",
  "specific_month",
  "specific_year",
  "last_n_days",
  "date_range",
  "current_invoice",
]);

const PAYMENT_METHODS = new Set<BFinancePaymentMethod>([
  "cash",
  "pix",
  "debit",
  "credit_card",
]);

const UPDATE_FIELDS = new Set<BFinanceUpdateField>([
  "description",
  "amount",
  "date",
  "category",
  "paymentMethod",
  "type",
]);

const UPDATE_REFERENCES = new Set<BFinanceUpdateReference>([
  "recent",
  "latest",
]);

function formatRecentTransactionPrompt(
  recentTransaction?: RecentTransactionReference | null,
): string {
  if (!recentTransaction) return "Nenhuma transacao recente manipulada.";
  return JSON.stringify({
    description: recentTransaction.description,
    amount: Math.abs(recentTransaction.amount),
    type: recentTransaction.type,
    date: recentTransaction.date,
    paymentMethod: recentTransaction.paymentMethod,
    cardName: recentTransaction.cardName,
    source: recentTransaction.source,
  });
}

function formatPendingClarificationPrompt(
  pendingClarification?: PendingClarificationContext | null,
): string {
  if (!pendingClarification) return "Nenhum esclarecimento pendente.";
  return [
    `Mensagem original: ${pendingClarification.originalMessage}`,
    `Pergunta feita ao usuario: ${pendingClarification.question}`,
    pendingClarification.command
      ? `Comando parcial: ${JSON.stringify(pendingClarification.command)}`
      : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function hasActiveClarificationInMemory(
  shortTermMemory?: ShortTermMemorySnapshot | null,
): boolean {
  const lastTurn = shortTermMemory?.turns.at(-1);
  if (!lastTurn) return false;
  const cmd = lastTurn.parameters?.command as BFinanceCommand | undefined;
  if (cmd?.action === "clarify") return true;
  if (/\?\s*$/.test(lastTurn.assistantReply.trim())) return true;
  return false;
}


function formatDateForPrompt(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function cleanJsonResponse(responseText: string): string {
  const cleaned = responseText
    .replace(/```json/g, "")
    .replace(/```/g, "")
    .trim();

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return cleaned.slice(firstBrace, lastBrace + 1);
  }

  return cleaned;
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength
    ? `${value.slice(0, maxLength - 3)}...`
    : value;
}

function buildMemoryPrompt(
  shortTermMemory?: ShortTermMemorySnapshot | null,
): string {
  if (!shortTermMemory || shortTermMemory.turns.length === 0) {
    return "Nenhuma memoria curta ativa.";
  }

  return shortTermMemory.turns
    .map((turn, index) => {
      return [
        `${index + 1}. Usuario: ${truncate(turn.userMessage, 220)}`,
        `   Ferramenta: ${turn.toolName}`,
        `   Parametros: ${JSON.stringify(turn.parameters)}`,
        `   Resposta: ${truncate(turn.assistantReply, 220)}`,
      ].join("\n");
    })
    .join("\n\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    return parseMoney(value) ?? undefined;
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function enumOrDefault<T extends string>(
  value: unknown,
  allowed: Set<T>,
  fallback: T,
): T {
  return typeof value === "string" && allowed.has(value as T)
    ? (value as T)
    : fallback;
}

function nullableString(value: unknown): string | null | undefined {
  if (value === null) return null;
  return asString(value);
}

function nullableNumber(value: unknown): number | null | undefined {
  if (value === null) return null;
  return asNumber(value);
}

function normalizeParsedCommand(parsed: unknown): BFinanceCommand {
  if (!isRecord(parsed)) {
    return buildClarificationCommand(
      "Não consegui entender com segurança. Você pode reformular o pedido?",
    );
  }

  const action = enumOrDefault(parsed.action, ACTIONS, "clarify");
  const resource = enumOrDefault(parsed.resource, RESOURCES, "transaction");
  const rawPeriod = isRecord(parsed.period) ? parsed.period : undefined;
  const rawScope = isRecord(parsed.scope) ? parsed.scope : undefined;
  const rawFilters = isRecord(parsed.filters) ? parsed.filters : undefined;
  const rawData = isRecord(parsed.data) ? parsed.data : undefined;
  const rawUpdate = isRecord(parsed.update) ? parsed.update : undefined;
  const rawClarification = isRecord(parsed.clarification)
    ? parsed.clarification
    : undefined;

  const operation =
    typeof parsed.operation === "string" &&
    OPERATIONS.has(parsed.operation as BFinanceOperation)
      ? (parsed.operation as BFinanceOperation)
      : undefined;

  const transactionType =
    typeof parsed.transactionType === "string" &&
    TRANSACTION_TYPES.has(parsed.transactionType as BFinanceTransactionType)
      ? (parsed.transactionType as BFinanceTransactionType)
      : undefined;

  const command: BFinanceCommand = {
    action,
    resource,
    confidence:
      typeof parsed.confidence === "number" &&
      Number.isFinite(parsed.confidence)
        ? Math.max(0, Math.min(parsed.confidence, 1))
        : 0.75,
  };

  if (operation) command.operation = operation;
  if (transactionType) command.transactionType = transactionType;

  if (rawPeriod) {
    command.period = {
      raw: nullableString(rawPeriod.raw) ?? null,
      type: enumOrDefault(rawPeriod.type, PERIOD_TYPES, "all"),
      startDate: nullableString(rawPeriod.startDate) ?? null,
      endDate: nullableString(rawPeriod.endDate) ?? null,
      month: nullableNumber(rawPeriod.month) ?? null,
      year: nullableNumber(rawPeriod.year) ?? null,
      days: nullableNumber(rawPeriod.days) ?? null,
      isExplicit: Boolean(asBoolean(rawPeriod.isExplicit)),
    };
  }

  if (rawScope) {
    command.scope = {
      includeNormalTransactions:
        asBoolean(rawScope.includeNormalTransactions) ?? true,
      includeCardTransactions:
        asBoolean(rawScope.includeCardTransactions) ?? false,
      cardName: nullableString(rawScope.cardName) ?? null,
      excludeCardTransactions:
        asBoolean(rawScope.excludeCardTransactions) ?? false,
      paymentMethod:
        typeof rawScope.paymentMethod === "string" &&
        PAYMENT_METHODS.has(rawScope.paymentMethod as BFinancePaymentMethod)
          ? (rawScope.paymentMethod as BFinancePaymentMethod)
          : null,
      excludePaymentMethod:
        typeof rawScope.excludePaymentMethod === "string" &&
        PAYMENT_METHODS.has(
          rawScope.excludePaymentMethod as BFinancePaymentMethod,
        )
          ? (rawScope.excludePaymentMethod as BFinancePaymentMethod)
          : null,
    };
  }

  if (rawFilters) {
    command.filters = {
      category: nullableString(rawFilters.category) ?? null,
      description: nullableString(rawFilters.description) ?? null,
      minAmount: nullableNumber(rawFilters.minAmount) ?? null,
      maxAmount: nullableNumber(rawFilters.maxAmount) ?? null,
      amount: nullableNumber(rawFilters.amount) ?? null,
      limit: nullableNumber(rawFilters.limit) ?? null,
      orderBy:
        rawFilters.orderBy === "date_asc" ||
        rawFilters.orderBy === "amount_desc" ||
        rawFilters.orderBy === "amount_asc"
          ? rawFilters.orderBy
          : "date_desc",
    };
  }

  if (rawData) {
    command.data = {
      description: nullableString(rawData.description) ?? null,
      amount: nullableNumber(rawData.amount) ?? null,
      category: nullableString(rawData.category) ?? null,
      date: nullableString(rawData.date) ?? null,
      cardName:
        nullableString(rawData.cardName) ??
        nullableString(rawData.card) ??
        null,
      paymentMethod: nullableString(rawData.paymentMethod) ?? null,
      installmentCount: nullableNumber(rawData.installmentCount) ?? null,
    };
  }

  if (rawUpdate) {
    const rawValue = rawUpdate.value;
    command.update = {
      field:
        typeof rawUpdate.field === "string" &&
        UPDATE_FIELDS.has(rawUpdate.field as BFinanceUpdateField)
          ? (rawUpdate.field as BFinanceUpdateField)
          : null,
      value:
        typeof rawValue === "number" && Number.isFinite(rawValue)
          ? rawValue
          : (nullableString(rawValue) ?? null),
      reference:
        typeof rawUpdate.reference === "string" &&
        UPDATE_REFERENCES.has(rawUpdate.reference as BFinanceUpdateReference)
          ? (rawUpdate.reference as BFinanceUpdateReference)
          : null,
      targetText: nullableString(rawUpdate.targetText) ?? null,
    };
  }

  if (rawClarification) {
    command.clarification = {
      question:
        asString(rawClarification.question) ||
        "Pode explicar um pouco melhor o que você quer fazer?",
      missingFields: Array.isArray(rawClarification.missingFields)
        ? rawClarification.missingFields.filter(
            (field): field is string => typeof field === "string",
          )
        : [],
    };
  }

  return command;
}

function buildClarificationCommand(question: string): BFinanceCommand {
  return {
    action: "clarify",
    resource: "transaction",
    clarification: {
      question,
      missingFields: [],
    },
    confidence: 0,
  };
}

function buildSystemInstruction(
  input: Pick<
    InterpreterInput,
    | "messageText"
    | "conversationHistory"
    | "shortTermMemory"
    | "recentTransaction"
    | "pendingClarification"
  > & { currentDate: Date },
): string {
  const today = formatDateForPrompt(input.currentDate);

  return `Voce e o Command Interpreter do bot WhatsApp do B-Finances.
Sua unica tarefa e converter a mensagem do usuario em UM JSON valido no contrato BFinanceCommand.

DATA DE HOJE: ${today}

ULTIMA TRANSACAO RECENTE (manipulada/criada recentemente):
${formatRecentTransactionPrompt(input.recentTransaction)}

CONTEXTO DE ESCLARECIMENTO PENDENTE:
${formatPendingClarificationPrompt(input.pendingClarification)}

HISTORICO RECENTE:
${input.conversationHistory}

MEMORIA CURTA:
${buildMemoryPrompt(input.shortTermMemory)}

CONTRATO DE SAIDA:
{
  "action": "query" | "create" | "update" | "delete" | "pay" | "help" | "clarify",
  "resource": "transaction" | "card_transaction" | "invoice" | "bill" | "investment" | "summary" | "settings",
  "operation": "list" | "total" | "summary" | "ranking" | "detail" | "mark_as_paid",
  "transactionType": "expense" | "income" | "all",
  "period": {
    "raw": string | null,
    "type": "all" | "today" | "yesterday" | "current_week" | "last_week" | "next_week" | "current_month" | "last_month" | "current_year" | "last_year" | "specific_month" | "specific_year" | "last_n_days" | "date_range" | "current_invoice",
    "startDate": string | null,
    "endDate": string | null,
    "month": number | null,
    "year": number | null,
    "days": number | null,
    "isExplicit": boolean
  },
  "scope": {
    "includeNormalTransactions": boolean,
    "includeCardTransactions": boolean,
    "cardName": string | null,
    "excludeCardTransactions": boolean,
    "paymentMethod": "cash" | "pix" | "debit" | "credit_card" | null,
    "excludePaymentMethod": "credit_card" | "pix" | "debit" | "cash" | null
  },
  "filters": {
    "category": string | null,
    "description": string | null,
    "minAmount": number | null,
    "maxAmount": number | null,
    "amount": number | null,
    "limit": number | null,
    "orderBy": "date_desc" | "date_asc" | "amount_desc" | "amount_asc"
  },
  "data": {
    "description": string | null,
    "amount": number | null,
    "category": string | null,
    "date": string | null,
    "cardName": string | null,
    "paymentMethod": string | null,
    "installmentCount": number | null
  },
  "update": {
    "field": "description" | "amount" | "date" | "category" | "paymentMethod" | "type" | null,
    "value": string | number | null,
    "reference": "recent" | "latest" | null,
    "targetText": string | null
  },
  "clarification": {
    "question": string,
    "missingFields": string[]
  },
  "confidence": number
}

REGRAS:
- Responda APENAS com JSON. Nao use markdown. Nao responda ao usuario.
- Ao preencher clarification.question, escreva em português do Brasil com acentuação correta.
- Nao execute regras finais de data, calculo ou escopo. Apenas interprete a intencao.
- Nao invente dados financeiros.
- REGRA CRITICA DE CONTINUIDADE DE CONTEXTO: Se houver CONTEXTO DE ESCLARECIMENTO PENDENTE ou se o HISTORICO RECENTE/MEMORIA CURTA mostrar que o assistente acabou de fazer uma pergunta para completar uma acao (ex.: "Qual despesa voce gostaria de excluir?", "Qual transacao quer alterar?", "Qual o valor?", "Qual descricao?"), interprete a mensagem atual COMO RESPOSTA A ESSA ACAO, combinando o contexto anterior com os novos dados! So abandone o contexto se o usuario iniciar claramente um assunto completamente novo (ex.: "quanto gastei hoje", "fatura do nubank", "ajuda").
- DISTINCAO RECEITA VS DESPESA (MUITO IMPORTANTE):
  - Quando OUTRA pessoa envia/transfere/paga/deposita dinheiro para o usuario ("mae me mandou um pix de 200", "joao me transferiu 50", "cliente me pagou 300", "caiu 100 na conta", "devolveram 80", "reembolso de 40", "vendi X por 90"), o dinheiro ENTROU -> transactionType: "income"!
  - Quando o USUARIO paga/envia/gasta/compra ("mandei um pix de 200 pra mae", "paguei 50 pro joao", "gastei 40 no almoco", "comprei X"), o dinheiro SAIU -> transactionType: "expense"!
  - Em recebimentos por Pix de pessoas ("mae me mandou um pix de 200"), use data.description concisa e clara (ex.: "Pix da mãe" ou "Mãe"), data.paymentMethod "pix", data.category "extra" (ou "other" se generico).
- Em toda criacao de transacao, preencha data.category com UMA categoria canonica.
- Categorias de despesa: fixes (contas fixas, luz, agua, internet e telefone), foods (mercado, restaurante, padaria, alimentos e lanches), housing (aluguel, condominio e moradia), transport (Uber, taxi, combustivel, estacionamento e transporte publico), delivery (iFood, Rappi e entrega de comida), shopping (roupas, calcados, eletronicos, farmacia e compras), subscriptions (assinaturas, mensalidades e streaming), entertainment (cinema, festas, viagens, shows e lazer) ou other.
- Categorias de receita: salary (salario e pagamento do trabalho principal), extra (freela, bonus, comissao, venda, presente, reembolso e renda extra) ou other.
- Use other somente quando a descricao nao der nenhuma pista util. O estabelecimento, produto ou servico citado deve ser usado para inferir a categoria.
- Se o usuario indicar explicitamente uma categoria, respeite a escolha dele.
- Exemplos de categoria: mercado/padaria/restaurante => foods; conta de luz/internet => fixes; tenis/roupa/Amazon => shopping; Uber/gasolina => transport; iFood => delivery; Netflix/academia => subscriptions; aluguel/condominio => housing; cinema/show => entertainment.
- Cartoes aceitos para scope.cardName/data.cardName: ${CREDIT_CARD_NAMES_TEXT}. Use esses nomes canonicos.
- O texto pode vir de audio transcrito ou ter erros de digitacao. Se o nome do cartao estiver parecido com um cartao aceito (ex.: "inte" ou "intel" => Inter, "nu bank" => Nubank, "mercado" => Mercado Pago), use o nome canonico mais proximo em vez de pedir esclarecimento.
- Mensagens no formato "<descricao> <valor> [reais] [no cartao X]" sao criacao de transacao: action create, transactionType expense, data.description com a descricao, data.amount com o valor e, se houver cartao, resource card_transaction, data.paymentMethod credit_card e data.cardName.
- Para "quanto gastei", "qnt foi de gasto", "quanto entrou": action query, resource transaction, operation total.
- Para "liste", "ultimas", "mostre", "busca", "procura": action query, operation list.
- Para "resumo financeiro", "como foi meu mes", "balanco", "minhas financas": action query, resource summary, operation summary.
- Para "estou gastando muito?", "analise minhas financas", "consultoria financeira" ou "onde posso economizar?": action query, resource summary, operation summary ou detail. Nao responda como consultor.
- Para "com qual categoria gastei mais?", "qual categoria cresceu mais?", "maiores categorias": action query, resource transaction, operation ranking.
- Para "fatura do Nubank" ou "quanto esta a fatura": action query, resource invoice, operation detail, scope de cartao.
- Para "quais minhas faturas em aberto" ou "todas as faturas pendentes": action query, resource invoice, operation list, sem misturar contas comuns.
- Para "liste os gastos da fatura", "quais gastos do cartao" ou "compras do cartao": action query, resource card_transaction, operation list, transactionType expense.
- Para "gastos do cartao" sem periodo, use period all/isExplicit false; a normalizacao/executor aplicara fatura atual.
- Para "todo historico do cartao", use period all/isExplicit true.
- Para "proxima semana", "ultima semana", "ultimos 10 dias" ou "de 01/06 ate 15/06", preencha o periodo quando souber; a normalizacao deterministica corrigira datas finais.
- Para "contas a pagar": action query, resource bill, operation list.
- Para "investimentos": action query, resource investment, operation summary.
- Para "gastei 50 conto no lanche": action create, resource transaction, transactionType expense, data preenchido.
- Para "comprei um tenis de 1500 parcelado em 10x": action create, resource card_transaction, transactionType expense, data.amount 1500 e data.installmentCount 10. O valor informado e o total da compra.
- Expressoes como "parcelado", "dividido", "em 5 vezes" ou "5x" indicam compra parcelada no cartao. Sem essas expressoes, installmentCount deve ser 1.
- Para "recebi 300 do freela": action create, resource transaction, transactionType income, data preenchido.
- EXCLUSOES (delete):
  - Para "excluir despesa", "apagar transacao", "quero deletar um gasto" (sem especificar qual): action delete, resource transaction, transactionType correspondente ("expense" | "income" | "all"), filters vazios (o executor perguntara os detalhes). NAO use action clarify!
  - Para "excluir a ultima transacao", "apaga o ultimo gasto", "deleta a ultima receita": action delete, resource transaction, update.reference "latest", transactionType correspondente, filters.description null.
  - Para "apaga essa", "exclui isso", "desfaz", "apaga a que acabei de lancar": action delete, resource transaction, update.reference "recent".
  - Para "excluir a despesa mae me mandou um", "apaga o pix de 200", "apaga o uber de ontem": action delete, preencha filters.description / filters.amount / period / scope conforme informado.
- ATUALIZACOES (update):
  - Use filters/period/scope SOMENTE para identificar a transacao existente e update SOMENTE para o campo e o novo valor. Nunca coloque o novo valor em filters.
  - Em "altere o valor para 4,75", use update.field amount, update.value 4.75 e update.reference recent.
  - Em "altere o valor da ultima despesa para 4,75", use update.field amount, update.value 4.75, update.reference latest e transactionType expense.
  - Em "altere o valor da padaria para 4,75", use filters.description padaria, update.field amount e update.value 4.75.
  - Em "era receita", "na verdade foi entrada", "mude para receita", "troque para despesa": action update, update.field "type", update.value "income" (ou "expense"), update.reference "recent" (se nao citar outra transacao).
- Para cartao de credito, use resource card_transaction apenas quando for uma compra/transacao de cartao; use resource invoice para fatura.
- Para "sem cartao", "ignore cartao", "tirando credito", marque escopo negativo. A normalizacao deterministica fara a correcao final.
- Para "agora so os acima de 500" ou "ordene do maior para o menor", use a memoria para manter a consulta anterior e alterar somente o filtro.
- Use action clarify SOMENTE quando realmente nao houver intencao identificavel nem mesmo usando HISTORICO RECENTE, MEMORIA CURTA e CONTEXTO DE ESCLARECIMENTO PENDENTE.

EXEMPLOS:
"quanto gastei esse mes?" => query transaction total expense current_month
"qnt foi de gasto mes passado?" => query transaction total expense last_month
"meus gastos de junho" => query transaction list expense specific_month
"quanto entrou mes passado?" => query transaction total income last_month
"liste meus lucros" => query transaction list income
"ultimas 10 transacoes" => query transaction list all, limit 10
"ultimos 5 gastos" => query transaction list expense, limit 5
"gastos no inter" => query transaction list expense, cardName Inter
"compras do nubank" => query transaction list expense, cardName Nubank
"quais minhas faturas em aberto" => query invoice list all
"fatura do cartao nubank" => query invoice detail all, cardName Nubank
"liste os gastos da fatura do nubank" => query card_transaction list expense, cardName Nubank, current_invoice
"despesas sem cartao" => query transaction list expense, exclude card
"so pix" => query transaction list all, paymentMethod pix
"gastos com comida" => query transaction list expense, category foods
"excluir despesa" => delete transaction expense (sem filtros)
"excluir a ultima transacao" => delete transaction all, update.reference latest
"apaga o ultimo gasto" => delete transaction expense, update.reference latest
"apaga essa" / "desfaz" => delete transaction all, update.reference recent
"apaga o uber de ontem" => delete transaction, description uber, yesterday
"excluir a despesa mae me mandou um" => delete transaction expense, filters.description "mae me mandou um"
"edita o mercado" => update transaction, description mercado
"altere o valor para 4,75" => update transaction, update amount 4.75, reference recent
"altere o valor da ultima despesa para 4,75" => update transaction expense, update amount 4.75, reference latest
"era receita, nao despesa" => update transaction, update field "type", value "income", reference recent
"paguei a conta de luz" => pay bill, description luz
"minhas contas pendentes" => query bill list
"como foi meu mes?" => query summary summary current_month
"Corte de cabelo 40 reais no cartao nubank" => create card_transaction expense, description "Corte de cabelo", amount 40, paymentMethod credit_card, cardName Nubank
"Mae me mandou um pix de 200 reais" => create transaction income, description "Pix da mãe", amount 200, category extra, paymentMethod pix
"Mandei um pix de 200 reais pra mae" => create transaction expense, description "Pix para mãe", amount 200, category other, paymentMethod pix
"Vendi um ventilador por 90 reais recebi no pix" => create transaction income, description "Ventilador", amount 90, category extra, paymentMethod pix
"transferencia 50 no cartao inte" => create card_transaction expense, description "Transferencia", amount 50, paymentMethod credit_card, cardName Inter`;
}

export async function interpretBFinanceCommand({
  messageText,
  conversationHistory,
  shortTermMemory = null,
  recentTransaction = null,
  pendingClarification = null,
  skipLocalFastPath = false,
  currentDate = getBrasiliaDate(),
  maxGenerationTimeMs = 15000,
}: InterpreterInput): Promise<BFinanceCommand> {
  const hasClarificationContext =
    skipLocalFastPath ||
    Boolean(pendingClarification) ||
    hasActiveClarificationInMemory(shortTermMemory);

  // 1. FAST-PATH: Somente para lancamentos diretos e inequivocos sem contexto pendente.
  // Frases conversacionais, com pronomes, terceiros ("mae me mandou"), negacoes ou
  // respostas a perguntas anteriores vao direto para a IA com historico completo.
  if (!hasClarificationContext && isSafeForLocalCreateFastPath(messageText)) {
    const fastLocalCommand = buildLocalFallbackCommand(messageText);
    if (fastLocalCommand) {
      console.info(
        "[CommandInterpreter] Fast-path local executado com sucesso (0ms):",
        JSON.stringify(fastLocalCommand),
      );
      return fastLocalCommand;
    }
  }

  // Fast-route determinístico para consultas rápidas comuns (saldo, faturas, gastos hoje)
  if (!pendingClarification) {
    const fastRoute = resolveFastRoute(messageText);
    if (fastRoute.type === "command") {
      console.info(
        "[CommandInterpreter] Fast-route determinístico executado com sucesso (0ms):",
        JSON.stringify(fastRoute.command),
      );
      return fastRoute.command;
    }
  }

  // 2. IA (Gemini): para consultas, relatórios, resumos, edições, exclusões e frases complexas.
  const input = {
    messageText,
    conversationHistory,
    shortTermMemory,
    recentTransaction,
    pendingClarification,
    currentDate,
  };

  try {
    const responseText = await generateContentWithTaskRouting({
      task: "COMMAND_INTERPRETATION",
      promptPayload: messageText,
      systemInstruction: buildSystemInstruction(input),
      generationConfig: {
        temperature: 0.1,
        maxOutputTokens: 2048,
        responseMimeType: "application/json",
      },
      timeoutMs: 5500,
      maxTotalTimeMs: maxGenerationTimeMs,
    });

    const parsed: unknown = JSON.parse(cleanJsonResponse(responseText));
    if (!isRecord(parsed)) {
      throw new Error(`Resposta da IA não é um objeto JSON: ${truncate(responseText, 200)}`);
    }
    return normalizeParsedCommand(parsed);
  } catch (error) {
    console.error("Erro ao interpretar comando B-Finances:", error);

    // Se a IA falhou, tenta o fallback local (se nao houver esclarecimento pendente de outro fluxo)
    const localCommand = !pendingClarification
      ? buildLocalFallbackCommand(messageText)
      : null;
    if (localCommand) {
      console.warn(
        "[CommandInterpreter] Usando interpretação local de fallback:",
        JSON.stringify(localCommand),
      );
      return localCommand;
    }

    return buildClarificationCommand(
      "Não consegui entender com segurança. Você pode reformular o pedido?",
    );
  }
}
