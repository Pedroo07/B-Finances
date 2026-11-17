import {
  findCreditCardNameInText,
  getCreditCardBankKey,
  getCreditCardName,
} from "@/lib/creditCards/catalog";
import {
  createCardInstallmentTransactions,
  createCardTransaction,
  getCardTransactions,
  type CardTransaction,
} from "@/lib/services/admin/cardTransactionsAdmin";
import {
  getPendingBills,
  getUpcomingBills,
  type BillAccount,
} from "@/lib/services/admin/billAccountsAdmin";
import {
  createTransaction,
  getTransactions,
  type Transaction,
} from "@/lib/services/admin/transactionsAdmin";
import {
  beginUpdateForTarget,
  buildTransactionSelectionMessage,
  createPendingUpdateAction,
  type UpdateTransactionTarget,
} from "../handlers/updateTransactionHandler";
import { getBrasiliaDate } from "../utils/brasiliaDate";
import {
  canonicalizeTransactionCategory,
  resolveTransactionCategory,
} from "./normalizers/categoryNormalizer";
import { resolveClosestOption, type TransactionValidationOption } from "./normalizers/transactionValidation";
import { resolveCreationDate } from "./normalizers/creationDateResolver";
import {
  compareCreatedAtDescending,
  resolveUpdateTargetStrategy,
} from "../handlers/updateTransactionFlow";
import {
  getAllCardInvoices,
  getCardInvoiceSummary,
  getCurrentCardInvoiceTransactions,
  getOpenCardInvoices,
  getUserCreditCards,
  type CardInvoiceTransactionsResult,
  type UserCreditCard,
} from "@/lib/services/admin/userCreditCardsAdmin";
import {
  getInvestments,
  type Investment,
} from "@/lib/services/admin/investmentsAdmin";
import {
  buildDeleteSelectionMessage,
  buildDeleteSingleConfirmationMessage,
  createPendingDeleteAction,
} from "../handlers/deleteTransactionHandler";
import { isGenericDeletePlaceholder } from "./normalizers/deleteNormalizer";
import { handlePaymentDetailed } from "../handlers/paymentHandler";
import { IntentType } from "../intents/intentTypes";
import type {
  BFinanceCommand,
  BFinanceCommandResult,
  BFinanceFilters,
  BFinancePaymentMethod,
  BFinancePeriod,
  BFinanceScope,
  CommandBillItem,
  CommandCardBreakdownItem,
  CommandInvestmentItem,
  CommandRankingItem,
  CommandTotals,
  CommandTransactionItem,
} from "./types";

type ExecutorInput = {
  userId: string;
  command: BFinanceCommand;
  messageText: string;
  conversationHistory?: string;
  phoneNumber?: string;
  recentTransaction?: UpdateTransactionTarget | null;
  whatsappMessageId?: string;
};

type TransactionQueryResult = {
  items: CommandTransactionItem[];
  totals: CommandTotals;
};

type PreparedTransactionQuery = {
  command: BFinanceCommand;
  period: BFinancePeriod;
  result: TransactionQueryResult;
  title?: string;
};

function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function formatDisplayDate(date: string): string {
  const [year, month, day] = date.split("-");
  if (!year || !month || !day) return date;
  return `${day}/${month}/${year}`;
}

function defaultPeriod(): BFinancePeriod {
  return {
    raw: null,
    type: "all",
    startDate: null,
    endDate: null,
    month: null,
    year: null,
    days: null,
    isExplicit: false,
  };
}

function defaultScope(): BFinanceScope {
  return {
    includeNormalTransactions: true,
    includeCardTransactions: true,
    cardName: null,
    excludeCardTransactions: false,
    paymentMethod: null,
    excludePaymentMethod: null,
  };
}

function currentInvoicePeriod(): BFinancePeriod {
  return {
    raw: "fatura atual",
    type: "current_invoice",
    startDate: null,
    endDate: null,
    month: null,
    year: null,
    days: null,
    isExplicit: false,
  };
}

function getCommandPeriod(command: BFinanceCommand): BFinancePeriod {
  return command.period ?? defaultPeriod();
}

function getCommandScope(command: BFinanceCommand): BFinanceScope {
  return command.scope ?? defaultScope();
}

function isCardOnlyQuery(command: BFinanceCommand): boolean {
  const scope = getCommandScope(command);
  return (
    command.action === "query" &&
    (command.resource === "transaction" ||
      command.resource === "card_transaction") &&
    scope.includeCardTransactions &&
    !scope.includeNormalTransactions &&
    !scope.excludeCardTransactions
  );
}

function cardDisplayName(card: UserCreditCard): string {
  return getCreditCardName(card.bankKey ?? card.id);
}

function withSelectedCard(
  command: BFinanceCommand,
  cardName: string,
): BFinanceCommand {
  const scope = getCommandScope(command);

  return {
    ...command,
    resource: "card_transaction",
    scope: {
      ...scope,
      includeNormalTransactions: false,
      includeCardTransactions: true,
      cardName,
      excludeCardTransactions: false,
      paymentMethod: "credit_card",
      excludePaymentMethod: null,
    },
    data: command.data
      ? {
          ...command.data,
          cardName,
          paymentMethod: command.data.paymentMethod ?? "credit_card",
        }
      : command.data,
  };
}

function withDefaultCurrentInvoice(command: BFinanceCommand): BFinanceCommand {
  const period = getCommandPeriod(command);

  if (!isCardOnlyQuery(command) || period.type !== "all" || period.isExplicit) {
    return command;
  }

  return {
    ...command,
    period: currentInvoicePeriod(),
  };
}

function buildCardSelectionMessage(cardNames: string[]): string {
  return [
    "Qual cartão você quer consultar?",
    "",
    ...cardNames.map((cardName, index) => `${index + 1}. ${cardName}`),
  ].join("\n");
}

async function prepareCardQueryCommand(
  userId: string,
  command: BFinanceCommand,
): Promise<{ command: BFinanceCommand } | { result: BFinanceCommandResult }> {
  const scope = getCommandScope(command);

  if (!isCardOnlyQuery(command) || scope.cardName) {
    return { command: withDefaultCurrentInvoice(command) };
  }

  const cards = await getUserCreditCards(userId);
  const cardNames = cards.map(cardDisplayName);

  if (cardNames.length === 0) {
    return {
      result: {
        success: true,
        kind: "ready_message",
        command,
        message:
          "Você ainda não tem cartões cadastrados. Cadastre um cartão no aplicativo para consultar os gastos.",
      },
    };
  }

  if (cardNames.length === 1) {
    return {
      command: withDefaultCurrentInvoice(
        withSelectedCard(command, cardNames[0]),
      ),
    };
  }

  return {
    result: {
      success: true,
      kind: "ready_message",
      command,
      message: buildCardSelectionMessage(cardNames),
      pendingAction: {
        type: "select_card_for_query",
        command,
        cards: cardNames.map((cardName, index) => ({
          index: index + 1,
          cardName,
        })),
      },
    },
  };
}

function withinPeriod(date: string, period: BFinancePeriod): boolean {
  if (period.startDate && date < period.startDate) return false;
  if (period.endDate && date > period.endDate) return false;
  return true;
}

function cardMatches(
  itemCardName: string | undefined,
  filterCardName?: string | null,
): boolean {
  if (!filterCardName) return true;

  const itemBankKey = getCreditCardBankKey(itemCardName ?? "");
  const filterBankKey = getCreditCardBankKey(filterCardName);

  if (itemBankKey && filterBankKey) return itemBankKey === filterBankKey;
  return normalizeText(itemCardName ?? "") === normalizeText(filterCardName);
}

function amountMatches(amount: number, filters: BFinanceFilters): boolean {
  const absoluteAmount = Math.abs(amount);

  if (filters.amount !== undefined && filters.amount !== null) {
    return Math.abs(absoluteAmount - Math.abs(filters.amount)) < 0.01;
  }

  if (filters.minAmount !== undefined && filters.minAmount !== null) {
    if (absoluteAmount < Math.abs(filters.minAmount)) return false;
  }

  if (filters.maxAmount !== undefined && filters.maxAmount !== null) {
    if (absoluteAmount > Math.abs(filters.maxAmount)) return false;
  }

  return true;
}

function textMatches(
  item: CommandTransactionItem,
  filters: BFinanceFilters,
): boolean {
  if (filters.category) {
    const normalizedCategory = normalizeText(filters.category);
    if (normalizeText(item.category ?? "") !== normalizedCategory) return false;
  }

  if (filters.description) {
    const needle = normalizeText(filters.description);
    const searchable = normalizeText(
      [item.description, item.category, item.cardName, item.paymentMethod]
        .filter(Boolean)
        .join(" "),
    );
    if (!searchable.includes(needle)) return false;
  }

  return amountMatches(item.amount, filters);
}

function normalTransactionToItem(
  transaction: Transaction,
): CommandTransactionItem {
  const type = transaction.type === "income" ? "income" : "expense";
  return {
    id: transaction.id,
    source: "transaction",
    description: transaction.description,
    date: transaction.date,
    amount:
      type === "income"
        ? Math.abs(transaction.amount)
        : -Math.abs(transaction.amount),
    category: transaction.category,
    type,
    paymentMethod: transaction.paymentMethod,
    cardName: null,
    createdAt: transaction.createdAt ?? null,
  };
}

function cardTransactionToItem(
  transaction: CardTransaction,
): CommandTransactionItem {
  return {
    id: transaction.id,
    source: "card_transaction",
    description: transaction.description,
    date: transaction.date,
    amount: -Math.abs(transaction.amount),
    category: transaction.category,
    type: "expense",
    paymentMethod: "credit_card",
    cardName: getCreditCardName(transaction.card),
    installmentNumber: transaction.installmentNumber ?? null,
    installmentCount: transaction.installmentCount ?? null,
    createdAt: transaction.createdAt ?? null,
  };
}

function filterNormalTransaction(
  item: CommandTransactionItem,
  command: BFinanceCommand,
): boolean {
  const period = getCommandPeriod(command);
  const scope = getCommandScope(command);
  const filters = command.filters ?? {};

  if (!scope.includeNormalTransactions) return false;
  if (!withinPeriod(item.date, period)) return false;
  if (command.transactionType === "expense" && item.type !== "expense")
    return false;
  if (command.transactionType === "income" && item.type !== "income")
    return false;

  if (scope.paymentMethod && scope.paymentMethod !== item.paymentMethod) {
    return false;
  }

  if (
    scope.excludePaymentMethod &&
    scope.excludePaymentMethod === item.paymentMethod
  ) {
    return false;
  }

  return textMatches(item, filters);
}

function filterCardTransaction(
  item: CommandTransactionItem,
  command: BFinanceCommand,
): boolean {
  const period = getCommandPeriod(command);
  const scope = getCommandScope(command);
  const filters = command.filters ?? {};

  if (!scope.includeCardTransactions || scope.excludeCardTransactions) {
    return false;
  }

  if (command.transactionType === "income") return false;
  if (!withinPeriod(item.date, period)) return false;
  if (!cardMatches(item.cardName ?? undefined, scope.cardName)) return false;

  return textMatches(item, filters);
}

function sortItems(
  items: CommandTransactionItem[],
  filters: BFinanceFilters | undefined,
): CommandTransactionItem[] {
  const orderBy = filters?.orderBy ?? "date_desc";
  return [...items].sort((a, b) => {
    if (orderBy === "created_desc") {
      return compareCreatedAtDescending(a, b);
    }
    if (orderBy === "date_asc") {
      const dateComparison = a.date.localeCompare(b.date);
      if (dateComparison !== 0) return dateComparison;
      return (a.createdAt ?? "").localeCompare(b.createdAt ?? "");
    }
    if (orderBy === "amount_desc")
      return Math.abs(b.amount) - Math.abs(a.amount);
    if (orderBy === "amount_asc")
      return Math.abs(a.amount) - Math.abs(b.amount);

    const dateComparison = b.date.localeCompare(a.date);
    if (dateComparison !== 0) return dateComparison;
    return (b.createdAt ?? "").localeCompare(a.createdAt ?? "");
  });
}

function applyLimit(
  items: CommandTransactionItem[],
  filters: BFinanceFilters | undefined,
): CommandTransactionItem[] {
  const limit = filters?.limit;
  if (!limit || limit <= 0) return items;
  return items.slice(0, Math.min(limit, 100));
}

function calculateTotals(items: CommandTransactionItem[]): CommandTotals {
  const income = items
    .filter((item) => item.type === "income")
    .reduce((sum, item) => sum + Math.abs(item.amount), 0);
  const normalExpense = items
    .filter((item) => item.type === "expense" && item.source === "transaction")
    .reduce((sum, item) => sum + Math.abs(item.amount), 0);
  const cardExpense = items
    .filter((item) => item.source === "card_transaction")
    .reduce((sum, item) => sum + Math.abs(item.amount), 0);
  const expense = normalExpense + cardExpense;

  return {
    income,
    normalExpense,
    cardExpense,
    expense,
    balance: income - expense,
    count: items.length,
  };
}

function buildCategoryRanking(
  items: CommandTransactionItem[],
): CommandRankingItem[] {
  const rankingsByCategory = items.reduce<Record<string, CommandRankingItem>>(
    (rankings, item) => {
      const label = item.category || "other";
      const current = rankings[label] ?? { label, total: 0, count: 0 };
      current.total += Math.abs(item.amount);
      current.count += 1;
      rankings[label] = current;
      return rankings;
    },
    {},
  );

  return Object.values(rankingsByCategory).sort((a, b) => b.total - a.total);
}

function buildPaidInvoiceCardBreakdown(
  cards: UserCreditCard[],
  items: CommandTransactionItem[],
): CommandCardBreakdownItem[] {
  const cardByPaymentTransaction = cards.reduce<Map<string, string>>(
    (references, card) => {
      for (const payment of Object.values(card.invoices ?? {})) {
        const transactionIds = [
          payment.transactionId,
          ...(payment.payments ?? []).map((entry) => entry.transactionId),
        ];
        for (const transactionId of transactionIds) {
          if (transactionId) {
            references.set(transactionId, cardDisplayName(card));
          }
        }
      }
      return references;
    },
    new Map(),
  );
  const totalsByCard = items
    .filter((item) => item.source === "transaction" && item.type === "expense")
    .reduce<Record<string, CommandCardBreakdownItem>>((totals, item) => {
      const referencedCard = cardByPaymentTransaction.get(item.id);
      const descriptionCard = findCreditCardNameInText(item.description);
      const normalizedCategory = normalizeText(item.category ?? "");
      const looksLikeInvoicePayment =
        referencedCard ||
        (/\bfatura\b/.test(normalizeText(item.description)) &&
          descriptionCard) ||
        normalizedCategory === "credit card" ||
        normalizedCategory === "credit_card";
      if (!looksLikeInvoicePayment) return totals;

      const cardName = referencedCard || descriptionCard || "Cartão";
      const current = totals[cardName] ?? { cardName, total: 0, count: 0 };
      current.total += Math.abs(item.amount);
      current.count += 1;
      totals[cardName] = current;
      return totals;
    }, {});

  return Object.values(totalsByCard).sort((a, b) => {
    const totalComparison = b.total - a.total;
    return totalComparison || a.cardName.localeCompare(b.cardName);
  });
}

function buildTransactionTitle(command: BFinanceCommand): string {
  const scope = getCommandScope(command);
  const typeLabel =
    command.transactionType === "income"
      ? "Receitas"
      : command.transactionType === "expense"
        ? "Despesas"
        : "Transações";

  if (scope.includeCardTransactions && !scope.includeNormalTransactions) {
    return scope.cardName
      ? `${typeLabel} do cartão ${scope.cardName}`
      : `${typeLabel} do cartão`;
  }

  if (scope.excludeCardTransactions) return `${typeLabel} sem cartão`;
  return typeLabel;
}

async function queryTransactions(
  userId: string,
  command: BFinanceCommand,
): Promise<TransactionQueryResult> {
  const scope = getCommandScope(command);
  const [normalTransactions, cardTransactions] = await Promise.all([
    scope.includeNormalTransactions
      ? getTransactions(userId)
      : Promise.resolve([]),
    scope.includeCardTransactions && !scope.excludeCardTransactions
      ? getCardTransactions(userId)
      : Promise.resolve([]),
  ]);

  const normalItems = normalTransactions
    .map(normalTransactionToItem)
    .filter((item) => filterNormalTransaction(item, command));
  const cardItems = cardTransactions
    .map(cardTransactionToItem)
    .filter((item) => filterCardTransaction(item, command));
  const items = applyLimit(
    sortItems([...normalItems, ...cardItems], command.filters),
    command.filters,
  );

  return {
    items,
    totals: calculateTotals(items),
  };
}

function invoicePeriodFromResult(
  invoice: CardInvoiceTransactionsResult,
): BFinancePeriod {
  return {
    raw: "fatura atual",
    type: "current_invoice",
    startDate: invoice.startDate,
    endDate: invoice.endDate,
    month: null,
    year: null,
    days: null,
    isExplicit: true,
  };
}

async function queryCurrentInvoiceTransactions(
  userId: string,
  command: BFinanceCommand,
): Promise<PreparedTransactionQuery | { response: BFinanceCommandResult }> {
  const scope = getCommandScope(command);
  const cardName = scope.cardName;

  if (!cardName) {
    return {
      response: {
        success: false,
        kind: "clarification",
        command,
        missingFields: ["cardName"],
        message: "Qual cartão você quer consultar?",
      },
    };
  }

  let invoice: CardInvoiceTransactionsResult;
  try {
    invoice = await getCurrentCardInvoiceTransactions(userId, cardName);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);

    if (message.includes("Credit card billing is not configured")) {
      return {
        response: {
          success: true,
          kind: "ready_message",
          command,
          message:
            "A fatura desse cartão ainda não está configurada. Configure o dia de fechamento e vencimento no aplicativo para consultar a fatura atual.",
        },
      };
    }

    if (message.includes("Credit card not found")) {
      return {
        response: {
          success: true,
          kind: "ready_message",
          command,
          message: "Não encontrei esse cartão cadastrado.",
        },
      };
    }

    throw error;
  }

  const period = invoicePeriodFromResult(invoice);
  const invoiceCommand = {
    ...command,
    period,
    scope: {
      ...scope,
      cardName: invoice.cardName,
    },
  };
  const items = invoice.transactions
    .map(cardTransactionToItem)
    .filter((item) => filterCardTransaction(item, invoiceCommand));
  const sortedItems = applyLimit(
    sortItems(items, invoiceCommand.filters),
    invoiceCommand.filters,
  );

  return {
    command: invoiceCommand,
    period,
    result: {
      items: sortedItems,
      totals: calculateTotals(sortedItems),
    },
    title: `Despesas da fatura atual do cartão ${invoice.cardName} (vence em ${formatDisplayDate(invoice.dueDate)})`,
  };
}

function toBillItem(bill: BillAccount): CommandBillItem {
  return {
    id: bill.id,
    description: bill.description,
    amount: Math.abs(bill.amount),
    dueDate: bill.dueDate,
    status: bill.status,
  };
}

function toInvestmentItem(investment: Investment): CommandInvestmentItem {
  return {
    id: investment.id,
    category: investment.category,
    balance: investment.balance || 0,
    totalYield: investment.total_yield || 0,
    liquidity: investment.liquidez,
  };
}

function normalizeCategory(
  command: BFinanceCommand,
  messageText: string,
  description: string,
): string {
  return resolveTransactionCategory({
    messageText,
    description,
    transactionType: command.transactionType,
    suggestedCategory: command.data?.category,
    filterCategory: command.filters?.category,
  });
}

const PAYMENT_METHOD_OPTIONS: TransactionValidationOption[] = [
  { value: "cash", label: "Dinheiro", aliases: ["cash", "especie"] },
  { value: "pix", label: "Pix", aliases: ["piz"] },
  { value: "debit", label: "Débito", aliases: ["debito", "debit", "cartao de debito"] },
  { value: "credit_card", label: "Cartão de crédito", aliases: ["credito", "cartao credito", "cartao de credito", "credit card"] },
];

function normalizePaymentMethod(command: BFinanceCommand): BFinancePaymentMethod | null {
  const method = command.data?.paymentMethod ?? command.scope?.paymentMethod;
  if (method === null || method === undefined || method === "") return "pix";
  const resolution = resolveClosestOption(String(method), PAYMENT_METHOD_OPTIONS);
  return resolution.status === "matched"
    ? (resolution.option.value as BFinancePaymentMethod)
    : null;
}

function getTransactionFieldPrompt(
  field: "cardName" | "paymentMethod" | "category",
  input: string,
  options: TransactionValidationOption[],
  command: BFinanceCommand,
  sourceMessageText: string,
): BFinanceCommandResult {
  const fieldLabel = field === "cardName" ? "cartão" : field === "paymentMethod" ? "método de pagamento" : "categoria";
  const question = input
    ? `Não consegui confirmar ${fieldLabel} “${input}”. Qual opção devo usar?`
    : `Qual ${fieldLabel} devo usar para essa transação?`;
  const message = [
    question,
    "",
    ...options.map((option, index) => `${index + 1}. ${option.label}`),
  ].join("\n");
  return {
    success: true,
    kind: "ready_message",
    command,
    message,
    pendingAction: {
      type: "clarify_transaction_field",
      field,
      input,
      command,
      sourceMessageText,
      options: options.map((option, index) => ({
        index: index + 1,
        value: option.value,
        label: option.label,
        aliases: option.aliases ?? [],
      })),
    },
  };
}

function extractExplicitCategoryInput(messageText: string): string | null {
  const normalized = messageText
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const match = normalized.match(
    /\b(?:categoria|categorize|categorizar|classifique|classificar)\b(?:\s+(?:como|em|na|no))?\s+([a-z]+(?:\s+[a-z]+)?)/,
  );
  return match?.[1]?.trim() ?? null;
}

const TRANSACTION_CATEGORY_OPTIONS: Record<string, TransactionValidationOption[]> = {
  expense: [
    { value: "fixes", label: "Contas fixas", aliases: ["fixas", "contas"] },
    { value: "foods", label: "Alimentação", aliases: ["comida", "mercado", "supermercado", "restaurante", "padaria"] },
    { value: "housing", label: "Moradia", aliases: ["casa", "aluguel"] },
    { value: "transport", label: "Transporte", aliases: ["uber", "combustivel"] },
    { value: "delivery", label: "Delivery", aliases: ["entrega", "ifood"] },
    { value: "shopping", label: "Compras", aliases: ["roupas", "eletronicos"] },
    { value: "subscriptions", label: "Assinaturas", aliases: ["streaming", "mensalidade"] },
    { value: "entertainment", label: "Lazer", aliases: ["cinema", "viagem"] },
    { value: "other", label: "Outros", aliases: ["outro", "outra"] },
  ],
  income: [
    { value: "salary", label: "Salário", aliases: ["salario", "ordenado"] },
    { value: "extra", label: "Renda extra", aliases: ["freela", "bonus"] },
    { value: "other", label: "Outros", aliases: ["outro", "outra"] },
  ],
};

async function executeCreateTransaction(
  userId: string,
  command: BFinanceCommand,
  messageText: string,
  whatsappMessageId?: string,
): Promise<BFinanceCommandResult> {
  const missingFields: string[] = [];
  const description = command.data?.description || command.filters?.description;
  const amount = command.data?.amount ?? command.filters?.amount ?? null;

  if (!description) missingFields.push("description");
  if (!amount || amount <= 0) missingFields.push("amount");

  if (missingFields.length > 0) {
    return {
      success: false,
      kind: "clarification",
      command,
      missingFields,
      message: "Preciso da descrição e do valor para adicionar a transação.",
    };
  }

  const descriptionText = description ?? "";
  const amountValue = amount ?? 0;
  const paymentMethod = normalizePaymentMethod(command);
  if (!paymentMethod) {
    const methodInput = String(command.data?.paymentMethod ?? command.scope?.paymentMethod ?? "");
    return getTransactionFieldPrompt("paymentMethod", methodInput, PAYMENT_METHOD_OPTIONS, command, messageText);
  }
  const date = resolveCreationDate(messageText, command.data?.date);
  const type = command.transactionType === "income" ? "income" : "expense";
  let category = normalizeCategory(command, messageText, descriptionText);
  const explicitCategory = extractExplicitCategoryInput(messageText);
  if (explicitCategory && !command.data?.categoryValidated) {
    const categoryOptions = TRANSACTION_CATEGORY_OPTIONS[type];
    const categoryResolution = resolveClosestOption(explicitCategory, categoryOptions);
    if (categoryResolution.status !== "matched") {
      return getTransactionFieldPrompt("category", explicitCategory, categoryOptions, command, messageText);
    }
    category = categoryResolution.option.value;
  } else if (!canonicalizeTransactionCategory(category, type)) {
    return getTransactionFieldPrompt("category", category, TRANSACTION_CATEGORY_OPTIONS[type], command, messageText);
  }
  const normalizedAmount =
    type === "income" ? Math.abs(amountValue) : -Math.abs(amountValue);
  const installmentRequested = Boolean(command.data?.installmentRequested);
  const installmentCount = command.data?.installmentCount ?? 1;

  if (installmentRequested && installmentCount === 1) {
    return {
      success: false,
      kind: "clarification",
      command,
      missingFields: ["installmentCount"],
      message:
        "Em quantas vezes foi parcelada a compra? Escolha entre 2x e 12x.",
    };
  }

  if (
    installmentRequested &&
    (!Number.isInteger(installmentCount) ||
      installmentCount < 2 ||
      installmentCount > 12)
  ) {
    return {
      success: false,
      kind: "clarification",
      command,
      missingFields: ["installmentCount"],
      message: "O parcelamento deve estar entre 2x e 12x.",
    };
  }

  const isInstallmentPurchase = installmentRequested && installmentCount > 1;
  const isCardPurchase =
    paymentMethod === "credit_card" ||
    command.resource === "card_transaction" ||
    isInstallmentPurchase;

  if (isCardPurchase) {
    const requestedCardName = command.data?.cardName || command.scope?.cardName || "";
    const cards = await getUserCreditCards(userId);
    const cardOptions: TransactionValidationOption[] = cards.map((card) => {
      const bankKey = card.bankKey ?? card.id;
      const canonicalName = cardDisplayName(card);
      return {
        value: canonicalName,
        label: canonicalName,
        aliases: [bankKey, ...(bankKey === "inter" ? ["iti"] : [])],
      };
    });

    if (cardOptions.length === 0) {
      return {
        success: true,
        kind: "ready_message",
        command,
        message: "Você ainda não tem cartões cadastrados. Cadastre um cartão no aplicativo antes de adicionar esta compra.",
      };
    }

    let cardName: string | null = null;
    if (requestedCardName) {
      const cardResolution = resolveClosestOption(requestedCardName, cardOptions);
      if (cardResolution.status !== "matched") {
        return getTransactionFieldPrompt("cardName", requestedCardName, cardOptions, command, messageText);
      }
      cardName = cardResolution.option.value;
    } else if (cardOptions.length === 1) {
      cardName = cardOptions[0].value;
    } else {
      return getTransactionFieldPrompt("cardName", "", cardOptions, command, messageText);
    }

    const resolvedCommand = withSelectedCard(command, cardName);

    if (isInstallmentPurchase) {
      const created = await createCardInstallmentTransactions(userId, {
        description: descriptionText,
        totalAmount: Math.abs(amountValue),
        category,
        purchaseDate: date,
        card: getCreditCardName(cardName),
        installmentCount,
        ...(whatsappMessageId ? { whatsappMessageId } : {}),
      });
      const item = cardTransactionToItem(created[0]);
      item.totalAmount = Math.abs(amountValue);

      return {
        success: true,
        kind: "transaction_created",
        command: resolvedCommand,
        item,
      };
    }

    const created = await createCardTransaction(userId, {
      description: descriptionText,
      amount: normalizedAmount,
      category,
      date,
      card: getCreditCardName(cardName),
      ...(whatsappMessageId ? { whatsappMessageId } : {}),
    });

    return {
      success: true,
      kind: "transaction_created",
      command: resolvedCommand,
      item: cardTransactionToItem(created),
    };
  }

  const created = await createTransaction(userId, {
    description: descriptionText,
    amount: normalizedAmount,
    category,
    date,
    type,
    paymentMethod,
    ...(whatsappMessageId ? { whatsappMessageId } : {}),
  });

  return {
    success: true,
    kind: "transaction_created",
    command,
    item: normalTransactionToItem(created),
  };
}

async function executeUpdateTransaction(
  userId: string,
  command: BFinanceCommand,
  recentTransaction?: UpdateTransactionTarget | null,
): Promise<BFinanceCommandResult> {
  const update = command.update ?? {};
  const filters = command.filters ?? {};
  const isContextOnlyReference =
    update.reference === "recent" && !update.targetText?.trim();
  const hasExplicitTarget =
    !isContextOnlyReference &&
    Boolean(
      filters.description ||
      filters.category ||
      (filters.amount !== null && filters.amount !== undefined) ||
      (filters.minAmount !== null && filters.minAmount !== undefined) ||
      (filters.maxAmount !== null && filters.maxAmount !== undefined) ||
      command.period?.isExplicit ||
      command.scope?.cardName,
    );

  const recentMatchesType =
    recentTransaction &&
    (command.transactionType === undefined ||
      command.transactionType === "all" ||
      command.transactionType === recentTransaction.type);
  const targetStrategy = resolveUpdateTargetStrategy({
    reference: update.reference,
    hasExplicitTarget,
    hasRecentTarget: Boolean(recentTransaction),
    recentMatchesType: Boolean(recentMatchesType),
  });

  if (targetStrategy === "recent" && recentTransaction) {
    const pendingResult = await beginUpdateForTarget(
      userId,
      recentTransaction,
      update,
      command,
    );
    return {
      success: true,
      kind: "ready_message",
      command,
      message: pendingResult.message,
      pendingAction: pendingResult.pendingAction,
      updatedItem: pendingResult.updatedTarget,
    };
  }

  if (targetStrategy === "criteria") {
    return {
      success: true,
      kind: "ready_message",
      command,
      message:
        "Qual transação você quer alterar? Dê uma pista, como descrição, valor, data ou cartão.",
      pendingAction: createPendingUpdateAction({
        step: "criteria",
        command,
        update,
      }),
    };
  }

  const targetCommand: BFinanceCommand = {
    ...command,
    filters: {
      ...filters,
      orderBy: update.reference === "latest" ? "created_desc" : "date_desc",
      ...(update.reference === "latest" ? { limit: 1 } : {}),
    },
    scope: command.scope ?? {
      includeNormalTransactions: true,
      includeCardTransactions: true,
      cardName: null,
      excludeCardTransactions: false,
      paymentMethod: null,
      excludePaymentMethod: null,
    },
  };
  const result = await queryTransactions(userId, targetCommand);
  const candidates = result.items.slice(0, 5) as UpdateTransactionTarget[];

  if (candidates.length === 0) {
    return {
      success: true,
      kind: "ready_message",
      command,
      message:
        "Não encontrei essa transação. Dê outra pista, como descrição, valor, data ou cartão.",
      pendingAction: createPendingUpdateAction({
        step: "criteria",
        command,
        update,
      }),
    };
  }

  if (candidates.length === 1) {
    const pendingResult = await beginUpdateForTarget(
      userId,
      candidates[0],
      update,
      command,
    );
    return {
      success: true,
      kind: "ready_message",
      command,
      message: pendingResult.message,
      pendingAction: pendingResult.pendingAction,
      updatedItem: pendingResult.updatedTarget,
    };
  }

  return {
    success: true,
    kind: "ready_message",
    command,
    message: buildTransactionSelectionMessage(candidates),
    pendingAction: createPendingUpdateAction({
      step: "transaction",
      candidates,
      command,
      update,
    }),
  };
}

const TARGET_TOKEN_STOPWORDS = new Set([
  "a",
  "o",
  "as",
  "os",
  "um",
  "uma",
  "uns",
  "umas",
  "de",
  "do",
  "da",
  "dos",
  "das",
  "em",
  "no",
  "na",
  "nos",
  "nas",
  "por",
  "para",
  "pra",
  "pro",
  "com",
  "e",
  "que",
]);

function matchesDescriptionTokens(
  item: CommandTransactionItem,
  description: string,
): boolean {
  const tokens = normalizeText(description)
    .split(/\s+/)
    .filter((token) => token.length >= 2 && !TARGET_TOKEN_STOPWORDS.has(token));
  if (tokens.length === 0) return false;
  const searchable = normalizeText(
    [item.description, item.category, item.cardName, item.paymentMethod]
      .filter(Boolean)
      .join(" "),
  );
  return tokens.every((token) => searchable.includes(token));
}

async function queryDeleteCandidates(
  userId: string,
  command: BFinanceCommand,
): Promise<UpdateTransactionTarget[]> {
  const result = await queryTransactions(userId, command);
  if (result.items.length > 0) {
    return result.items.slice(0, 8) as UpdateTransactionTarget[];
  }

  const description = command.filters?.description;
  if (!description) return [];

  // Fallback por tokens relevantes (ex: "mae mandou" encontra "Mae me mandou um").
  const relaxedCommand: BFinanceCommand = {
    ...command,
    filters: {
      ...command.filters,
      description: null,
      limit: null,
    },
  };
  const relaxedResult = await queryTransactions(userId, relaxedCommand);
  const tokenMatches = applyLimit(
    relaxedResult.items.filter((item) =>
      matchesDescriptionTokens(item, description),
    ),
    command.filters,
  );
  return tokenMatches.slice(0, 8) as UpdateTransactionTarget[];
}

async function executeDeleteTransaction(
  userId: string,
  command: BFinanceCommand,
  recentTransaction?: UpdateTransactionTarget | null,
): Promise<BFinanceCommandResult> {
  const rawDescription = command.filters?.description || command.data?.description;
  const description = isGenericDeletePlaceholder(rawDescription)
    ? null
    : (rawDescription ?? null);
  const filters: BFinanceFilters = {
    ...command.filters,
    description,
    amount: command.filters?.amount ?? command.data?.amount ?? null,
  };
  const reference = command.update?.reference ?? null;
  const hasExplicitTarget = Boolean(
    description ||
      filters.category ||
      (filters.amount !== null && filters.amount !== undefined) ||
      (filters.minAmount !== null && filters.minAmount !== undefined) ||
      (filters.maxAmount !== null && filters.maxAmount !== undefined) ||
      command.period?.isExplicit ||
      command.scope?.cardName ||
      command.scope?.paymentMethod,
  );

  const recentMatchesType =
    recentTransaction &&
    (command.transactionType === undefined ||
      command.transactionType === "all" ||
      command.transactionType === recentTransaction.type);

  if (reference === "recent" && !hasExplicitTarget) {
    if (recentTransaction && recentMatchesType) {
      return {
        success: true,
        kind: "ready_message",
        command,
        message: buildDeleteSingleConfirmationMessage(recentTransaction),
        pendingAction: createPendingDeleteAction({
          step: "confirm",
          target: recentTransaction,
          command,
        }),
      };
    }

    return {
      success: true,
      kind: "ready_message",
      command,
      message:
        'Qual transação você gostaria de excluir? Dê uma pista, como descrição, valor, data, cartão, ou diga "a última".',
      pendingAction: createPendingDeleteAction({
        step: "criteria",
        command,
      }),
    };
  }

  if (!hasExplicitTarget && reference !== "latest") {
    const noun =
      command.transactionType === "expense"
        ? "despesa"
        : command.transactionType === "income"
          ? "receita"
          : "transação";
    return {
      success: true,
      kind: "ready_message",
      command,
      message: `Qual ${noun} você gostaria de excluir? Dê uma pista, como descrição, valor, data, cartão, ou diga "a última".`,
      pendingAction: createPendingDeleteAction({
        step: "criteria",
        command,
      }),
    };
  }

  const targetCommand: BFinanceCommand = {
    ...command,
    filters: {
      ...filters,
      orderBy: reference === "latest" ? "created_desc" : "date_desc",
      ...(reference === "latest" ? { limit: 1 } : { limit: 8 }),
    },
    scope: command.scope ?? {
      includeNormalTransactions: true,
      includeCardTransactions: true,
      cardName: null,
      excludeCardTransactions: false,
      paymentMethod: null,
      excludePaymentMethod: null,
    },
  };

  let candidates = await queryDeleteCandidates(userId, targetCommand);

  // Se o usuario informou descricao/valor explicitos com um tipo especifico ("excluir a despesa X"),
  // mas a transacao foi salva com o tipo oposto, faz uma busca ampla antes de falhar.
  if (
    candidates.length === 0 &&
    reference !== "latest" &&
    hasExplicitTarget &&
    targetCommand.transactionType &&
    targetCommand.transactionType !== "all"
  ) {
    candidates = await queryDeleteCandidates(userId, {
      ...targetCommand,
      transactionType: "all",
    });
  }

  if (candidates.length === 0) {
    return {
      success: true,
      kind: "ready_message",
      command,
      message:
        '❌ Não encontrei nenhuma transação com essa pista. Tente informar outro detalhe (descrição, valor, data ou cartão) ou envie "cancelar".',
      pendingAction: createPendingDeleteAction({
        step: "criteria",
        command,
      }),
    };
  }

  if (candidates.length === 1) {
    return {
      success: true,
      kind: "ready_message",
      command,
      message: buildDeleteSingleConfirmationMessage(candidates[0]),
      pendingAction: createPendingDeleteAction({
        step: "confirm",
        target: candidates[0],
        command,
      }),
    };
  }

  return {
    success: true,
    kind: "ready_message",
    command,
    message: buildDeleteSelectionMessage(candidates),
    pendingAction: createPendingDeleteAction({
      step: "select",
      candidates,
      command,
    }),
  };
}

async function executePayment(
  userId: string,
  command: BFinanceCommand,
): Promise<BFinanceCommandResult> {
  const isInvoice = command.resource === "invoice";
  const description = command.data?.description || command.filters?.description;
  const card = command.data?.cardName || command.scope?.cardName;
  const amount = command.data?.amount ?? command.filters?.amount ?? undefined;

  if (isInvoice && !card) {
    return {
      success: false,
      kind: "clarification",
      command,
      missingFields: ["cardName"],
      message: "Qual fatura ou cartão você pagou?",
    };
  }

  if (isInvoice && (!amount || amount <= 0)) {
    return {
      success: false,
      kind: "clarification",
      command,
      missingFields: ["amount"],
      message: "Qual valor você pagou nessa fatura?",
    };
  }

  if (!isInvoice && !description) {
    return {
      success: false,
      kind: "clarification",
      command,
      missingFields: ["description"],
      message: "Qual conta você pagou?",
    };
  }

  const result = await handlePaymentDetailed(
    userId,
    isInvoice ? IntentType.PAY_CARD_INVOICE : IntentType.PAY_BILL,
    isInvoice
      ? {
          card,
          amount,
          month: command.period?.month ?? undefined,
          year: command.period?.year ?? undefined,
        }
      : { description },
  );

  return {
    success: true,
    kind: "ready_message",
    command,
    message: result.message,
    ...(result.pendingAction ? { pendingAction: result.pendingAction } : {}),
  };
}

async function executeInvoiceQuery(
  userId: string,
  command: BFinanceCommand,
): Promise<BFinanceCommandResult> {
  const today = getBrasiliaDate();
  const period = getCommandPeriod(command);
  const month = period.month || today.getMonth() + 1;
  const year = period.year || today.getFullYear();
  const cardName = command.scope?.cardName || command.data?.cardName || null;
  const hasExplicitInvoicePeriod = Boolean(
    period.isExplicit && period.month && period.year,
  );

  try {
    if (cardName) {
      const invoice = hasExplicitInvoicePeriod
        ? await getCardInvoiceSummary(userId, cardName, year, month)
        : await getCurrentCardInvoiceTransactions(
            userId,
            cardName,
            `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`,
          );
      const item = {
        cardName: invoice.cardName,
        amount: invoice.amount,
        dueDate: invoice.dueDate,
        periodKey: invoice.periodKey,
      };

      return {
        success: true,
        kind: "invoice_summary",
        command,
        title: `Fatura do cartão ${invoice.cardName}`,
        mode: hasExplicitInvoicePeriod ? "period" : "open",
        period: {
          ...period,
          month: hasExplicitInvoicePeriod ? month : null,
          year: hasExplicitInvoicePeriod ? year : null,
        },
        invoices: item.amount > 0.01 ? [item] : [],
        total: item.amount,
      };
    }

    const invoices = hasExplicitInvoicePeriod
      ? await getAllCardInvoices(userId, year, month)
      : await getOpenCardInvoices(
          userId,
          `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`,
        );
    const total = invoices.reduce((sum, invoice) => sum + invoice.amount, 0);

    return {
      success: true,
      kind: "invoice_summary",
      command,
      title: hasExplicitInvoicePeriod ? "Faturas" : "Faturas em aberto",
      mode: hasExplicitInvoicePeriod ? "period" : "open",
      period: {
        ...period,
        month: hasExplicitInvoicePeriod ? month : null,
        year: hasExplicitInvoicePeriod ? year : null,
      },
      invoices,
      total,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("Credit card billing is not configured")) {
      return {
        success: true,
        kind: "ready_message",
        command,
        message:
          "A fatura desse cartão ainda não está configurada. Configure o dia de fechamento e vencimento no aplicativo.",
      };
    }
    if (message.includes("Credit card not found")) {
      return {
        success: true,
        kind: "ready_message",
        command,
        message: "Não encontrei esse cartão cadastrado.",
      };
    }
    throw error;
  }
}

async function executeBillsQuery(
  userId: string,
  command: BFinanceCommand,
): Promise<BFinanceCommandResult> {
  const days = command.filters?.limit ?? command.period?.days ?? null;
  const period = getCommandPeriod(command);
  const bills =
    period.isExplicit && period.startDate && period.endDate
      ? (await getPendingBills(userId)).filter((bill) =>
          withinPeriod(bill.dueDate, period),
        )
      : days && days <= 14
        ? await getUpcomingBills(userId, days)
        : await getPendingBills(userId);
  const billItems = bills.map(toBillItem);
  const total = billItems.reduce((sum, bill) => sum + bill.amount, 0);

  return {
    success: true,
    kind: "bill_list",
    command,
    title: "Contas a pagar",
    bills: billItems,
    total,
  };
}

async function executeInvestmentsQuery(
  userId: string,
  command: BFinanceCommand,
): Promise<BFinanceCommandResult> {
  const investments = (await getInvestments(userId)).map(toInvestmentItem);
  const totalBalance = investments.reduce(
    (sum, investment) => sum + investment.balance,
    0,
  );
  const totalYield = investments.reduce(
    (sum, investment) => sum + investment.totalYield,
    0,
  );

  return {
    success: true,
    kind: "investment_summary",
    command,
    title: "Investimentos",
    investments,
    totalBalance,
    totalYield,
  };
}

async function executeSummaryQuery(
  userId: string,
  command: BFinanceCommand,
): Promise<BFinanceCommandResult> {
  const period = getCommandPeriod(command);
  const [transactionResult, allPendingBills, investments, cards] =
    await Promise.all([
      queryTransactions(userId, {
        ...command,
        resource: "transaction",
        transactionType: "all",
        scope: {
          includeNormalTransactions: true,
          includeCardTransactions: true,
          cardName: null,
          excludeCardTransactions: false,
          paymentMethod: null,
          excludePaymentMethod: null,
        },
        filters: {
          orderBy: "date_desc",
          limit: null,
        },
      }),
      getPendingBills(userId),
      getInvestments(userId),
      getUserCreditCards(userId),
    ]);
  const pendingBills = allPendingBills.filter((bill) =>
    withinPeriod(bill.dueDate, period),
  );
  const totals = {
    ...transactionResult.totals,
    balance:
      transactionResult.totals.income - transactionResult.totals.normalExpense,
  };

  return {
    success: true,
    kind: "financial_summary",
    command,
    title: "Resumo financeiro",
    period,
    totals,
    cardBreakdown: buildPaidInvoiceCardBreakdown(
      cards,
      transactionResult.items,
    ),
    categoryBreakdown: buildCategoryRanking(
      transactionResult.items.filter((item) => item.type === "expense"),
    ),
    pendingBills: pendingBills.map(toBillItem),
    investments: investments.map(toInvestmentItem),
  };
}

function buildTransactionQueryResponse(
  command: BFinanceCommand,
  result: TransactionQueryResult,
  period: BFinancePeriod,
  title: string = buildTransactionTitle(command),
): BFinanceCommandResult {
  if (command.operation === "ranking") {
    const rankings = buildCategoryRanking(result.items);
    return {
      success: true,
      kind: "category_ranking",
      command,
      title: `${title} por categoria`,
      period,
      rankings,
      total: rankings.reduce((sum, item) => sum + item.total, 0),
    };
  }

  if (command.operation === "total") {
    return {
      success: true,
      kind: "transaction_total",
      command,
      title,
      period,
      totals: result.totals,
      items: result.items,
    };
  }

  return {
    success: true,
    kind: "transaction_list",
    command,
    title,
    period,
    totals: result.totals,
    items: result.items,
  };
}

async function executeTransactionQuery(
  userId: string,
  command: BFinanceCommand,
): Promise<BFinanceCommandResult> {
  const prepared = await prepareCardQueryCommand(userId, command);
  if ("result" in prepared) return prepared.result;

  const preparedCommand = prepared.command;

  if (getCommandPeriod(preparedCommand).type === "current_invoice") {
    const invoiceQuery = await queryCurrentInvoiceTransactions(
      userId,
      preparedCommand,
    );
    if ("response" in invoiceQuery) return invoiceQuery.response;

    return buildTransactionQueryResponse(
      invoiceQuery.command,
      invoiceQuery.result,
      invoiceQuery.period,
      invoiceQuery.title,
    );
  }

  const result = await queryTransactions(userId, preparedCommand);
  const period = getCommandPeriod(preparedCommand);
  return buildTransactionQueryResponse(preparedCommand, result, period);
}

export async function executeBFinanceCommand({
  userId,
  command,
  messageText,
  recentTransaction,
  whatsappMessageId,
}: ExecutorInput): Promise<BFinanceCommandResult> {
  try {
    if (command.action === "help") {
      return {
        success: true,
        kind: "ready_message",
        command,
        message:
          "Você pode adicionar gastos e receitas, listar transações, consultar faturas, contas, investimentos e pedir um resumo financeiro.",
      };
    }

    if (command.action === "clarify") {
      return {
        success: false,
        kind: "clarification",
        command,
        message:
          command.clarification?.question ||
          "Pode explicar um pouco melhor o que você quer fazer?",
        missingFields: command.clarification?.missingFields,
      };
    }

    if (command.action === "create" && command.resource === "transaction") {
      return await executeCreateTransaction(
        userId,
        command,
        messageText,
        whatsappMessageId,
      );
    }

    if (
      command.action === "create" &&
      command.resource === "card_transaction"
    ) {
      return await executeCreateTransaction(
        userId,
        command,
        messageText,
        whatsappMessageId,
      );
    }

    if (
      command.action === "delete" &&
      (command.resource === "transaction" ||
        command.resource === "card_transaction")
    ) {
      return await executeDeleteTransaction(userId, command, recentTransaction);
    }

    if (
      command.action === "update" &&
      (command.resource === "transaction" ||
        command.resource === "card_transaction")
    ) {
      return await executeUpdateTransaction(userId, command, recentTransaction);
    }

    if (command.action === "pay") {
      return await executePayment(userId, command);
    }

    if (command.action !== "query") {
      return {
        success: false,
        kind: "clarification",
        command,
        message: "Não entendi qual ação você quer executar.",
      };
    }

    if (
      command.resource === "transaction" ||
      command.resource === "card_transaction"
    ) {
      return await executeTransactionQuery(userId, command);
    }

    if (command.resource === "summary") {
      return await executeSummaryQuery(userId, command);
    }

    if (command.resource === "invoice") {
      return await executeInvoiceQuery(userId, command);
    }

    if (command.resource === "bill") {
      return await executeBillsQuery(userId, command);
    }

    if (command.resource === "investment") {
      return await executeInvestmentsQuery(userId, command);
    }

    return {
      success: false,
      kind: "clarification",
      command,
      message: "Não entendi muito bem o que você quer consultar.",
    };
  } catch (error) {
    console.error("Erro ao executar comando B-Finances:", error);
    return {
      success: false,
      kind: "error",
      command,
      message: "Ocorreu um erro ao processar sua solicitação. Tente novamente.",
    };
  }
}
