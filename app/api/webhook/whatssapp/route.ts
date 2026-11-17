import { NextResponse } from "next/server";
import { db } from "@/lib/firebaseAdmin";
import { generateContentWithTaskRouting } from "@/lib/whatsapp/ai/geminiClient";
import { getPhoneVariations } from "@/lib/utils";
import { sendWhatsAppMessage, markWhatsAppMessageAsRead } from "@/lib/whatsapp";
import { confirmDeleteTool } from "@/lib/whatsapp/tools";
import { resolveFindTransactionSelection } from "@/lib/whatsapp/handlers/findTransactionHandler";
import {
  beginUpdateForTarget,
  createQuerySelectionAction,
  handleUpdateTransactionPendingAction,
  isPendingQueryTransactionSelectionAction,
  isPendingUpdateTransactionAction,
  resolveQueryTransactionSelection,
  type PendingUpdateTransactionAction,
  type UpdateTransactionTarget,
} from "@/lib/whatsapp/handlers/updateTransactionHandler";
import {
  handleDeleteTransactionPendingAction,
  isPendingDeleteTransactionAction,
  type PendingDeleteTransactionAction,
} from "@/lib/whatsapp/handlers/deleteTransactionHandler";
import {
  confirmBillSelection,
  type PendingBillSelectionAction,
} from "@/lib/whatsapp/handlers/paymentHandler";
import { clearlyStartsNewCommand } from "@/lib/whatsapp/handlers/updateTransactionFlow";
import { resolveFastRoute } from "@/lib/whatsapp/commands/fastRouter";
import {
  interpretBFinanceCommand,
  type PendingClarificationContext,
} from "@/lib/whatsapp/commands/commandInterpreter";
import { executeBFinanceCommand } from "@/lib/whatsapp/commands/commandExecutor";
import { formatBFinanceResponse } from "@/lib/whatsapp/commands/responseFormatter";
import { normalizeCommandFilters } from "@/lib/whatsapp/commands/normalizers/filterNormalizer";
import { normalizeCommandInstallments } from "@/lib/whatsapp/commands/normalizers/installmentNormalizer";
import { normalizeCommandCategory } from "@/lib/whatsapp/commands/normalizers/categoryNormalizer";
import { normalizeCommandUpdate } from "@/lib/whatsapp/commands/normalizers/updateNormalizer";
import { normalizeCommandDelete } from "@/lib/whatsapp/commands/normalizers/deleteNormalizer";
import { normalizeCommandPeriod } from "@/lib/whatsapp/commands/normalizers/periodNormalizer";
import { normalizeCommandScope } from "@/lib/whatsapp/commands/normalizers/scopeNormalizer";
import { normalizeCommandResource } from "@/lib/whatsapp/commands/normalizers/resourceNormalizer";
import { resolveClosestOption, type TransactionValidationOption } from "@/lib/whatsapp/commands/normalizers/transactionValidation";
import type { BFinanceCommand } from "@/lib/whatsapp/commands/types";
import {
  getSession,
  updateSessionHistory,
  setPendingAction,
  getPendingAction,
  clearPendingAction,
  checkRateLimit,
  getLastTransactionReference,
  rememberLastTransactionReference,
  clearLastTransactionReference,
  saveShortTermMemorySnapshot,
  type RecentTransactionReference,
} from "@/lib/whatsapp/utils/sessionManager";
import {
  getShortTermMemory,
  hydrateShortTermMemory,
  rememberShortTermTopic,
  type ShortTermMemorySnapshot,
} from "@/lib/whatsapp/utils/shortTermMemory";
import { getBrasiliaDate } from "@/lib/whatsapp/utils/brasiliaDate";
import { extractMoney } from "@/lib/whatsapp/utils/moneyParser";
import {
  acquireMessageLock,
  markMessageCompleted,
  markMessageFailed,
  isMessageStale,
} from "@/lib/whatsapp/utils/messageDeduplicator";

const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
const WHATSAPP_ACCESS_TOKEN = process.env.WHATSAPP_ACCESS_TOKEN!;

// Permite que a função rode tempo suficiente para os fallbacks entre modelos
// do Gemini acontecerem (o padrão da Vercel pode ser 10s).
export const maxDuration = 60;

// Orçamento total de IA por mensagem e o mínimo garantido para o interpretador,
// mesmo que banco/transcrição já tenham consumido parte do tempo.
const REQUEST_AI_BUDGET_MS = 30000;
const MIN_INTERPRETER_BUDGET_MS = 10000;

const userPhoneCache = new Map<string, { userId: string; expiresAt: number }>();

async function getUserIdByPhone(phoneNumber: string): Promise<string | null> {
  const cached = userPhoneCache.get(phoneNumber);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.userId;
  }

  try {
    const variations = getPhoneVariations(phoneNumber);
    const snapshot = await db
      .collection("users")
      .where("phoneNumber", "in", variations)
      .limit(1)
      .get();

    if (!snapshot.empty) {
      const id = snapshot.docs[0].id;
      userPhoneCache.set(phoneNumber, {
        userId: id,
        expiresAt: Date.now() + 60 * 60 * 1000, // 1 hora de cache
      });
      return id;
    }
  } catch (err) {
    console.error("Erro ao buscar usuario por telefone:", err);
  }

  return null;
}

async function downloadWhatsAppAudio(mediaId: string): Promise<{
  buffer: Buffer;
  mimeType: string;
}> {
  const mediaResponse = await fetch(
    `https://graph.facebook.com/v23.0/${mediaId}`,
    {
      headers: {
        Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`,
      },
    },
  );

  if (!mediaResponse.ok) {
    const errorBody = await mediaResponse.text();
    console.error("META ERROR:", errorBody);
    throw new Error(
      `Erro ao buscar midia: ${mediaResponse.status} ${errorBody}`,
    );
  }

  const mediaData = await mediaResponse.json();
  const audioResponse = await fetch(mediaData.url, {
    headers: {
      Authorization: `Bearer ${WHATSAPP_ACCESS_TOKEN}`,
    },
  });

  if (!audioResponse.ok) {
    throw new Error(
      `Erro ao baixar audio: ${audioResponse.status} ${audioResponse.statusText}`,
    );
  }

  const arrayBuffer = await audioResponse.arrayBuffer();
  const rawMimeType = mediaData.mime_type || "audio/ogg";
  const cleanMimeType = rawMimeType.split(";")[0].trim() || "audio/ogg";

  return {
    buffer: Buffer.from(arrayBuffer),
    mimeType: cleanMimeType,
  };
}

async function transcribeAudio(
  audioBuffer: Buffer,
  mimeType: string,
): Promise<string> {
  const promptPayload = [
    {
      inlineData: {
        mimeType,
        data: audioBuffer.toString("base64"),
      },
    },
    {
      text: "Transcreva com precisao apenas o conteudo deste audio em portugues do Brasil. Este e um assistente de controle financeiro pessoal. Se o usuario falar valores monetarios coloquiais em reais e centavos (como 'vinte e sete e dez', 'quinze e cinquenta', 'dois e cinquenta'), transcreva no formato monetario em reais (ex: '27,10', '15,50' ou '27 reais e 10 centavos') e nunca como milhares (nao transcreva como 2710 ou 2.710). Mantenha nomes de bancos e cartoes como Inter, Nubank, Itau, C6. Retorne somente a transcricao, sem explicacoes adicionais.",
    },
  ];

  return await generateContentWithTaskRouting({
    task: "AUDIO_TRANSCRIPTION",
    promptPayload,
    timeoutMs: 6000,
    maxTotalTimeMs: 12000,
  });
}

function buildHistoryString(
  history: Array<{ role: string; text: string }> | undefined,
  currentMessageText: string,
): string {
  if (!history || history.length === 0) return "Nenhum historico anterior.";
  const historyWithoutCurrentMessage = [...history];
  const lastEntry = historyWithoutCurrentMessage.at(-1);
  if (
    lastEntry?.role === "user" &&
    lastEntry.text.trim() === currentMessageText.trim()
  ) {
    historyWithoutCurrentMessage.pop();
  }
  const recentHistory = historyWithoutCurrentMessage.slice(-8);
  if (recentHistory.length === 0) return "Nenhum historico anterior.";
  return recentHistory.map((h) => `${h.role}: ${h.text}`).join("\n");
}

function normalizeFreeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

function isPendingActionResponse(messageText: string): boolean {
  const normalized = normalizeFreeText(messageText);

  return (
    /^#?\s*\d+\s*$/.test(normalized) ||
    /^(sim|s|confirmar|confirmo|pode apagar|pode deletar|pode excluir|nao|n|cancelar|cancela)$/.test(
      normalized,
    )
  );
}

function isNumericSelectionResponse(messageText: string): boolean {
  return /^#?\s*\d+\s*$/.test(messageText.trim());
}
function isCancelPendingResponse(messageText: string): boolean {
  const normalized = normalizeFreeText(messageText);
  return /^(cancelar|cancela|cancelado|nao|n|nenhuma?|nenhum|nenhuma delas|deixa|deixa pra la|deixa quieto|sair|voltar|esquece|ignora)$/i.test(
    normalized,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function rememberTransactionTarget(
  phoneNumber: string,
  target: UpdateTransactionTarget,
): Promise<void> {
  await rememberLastTransactionReference(phoneNumber, {
    id: target.id,
    source: target.source,
    description: target.description,
    date: target.date,
    amount: target.amount,
    category: target.category ?? null,
    type: target.type,
    paymentMethod: target.paymentMethod ?? null,
    cardName: target.cardName ?? null,
    createdAt: target.createdAt ?? null,
  });
}

function buildPendingUpdateCriteriaCommand(
  pendingAction: PendingUpdateTransactionAction,
  messageText: string,
  currentDate: Date,
): BFinanceCommand | null {
  if (!pendingAction.command) return null;

  const normalized = normalizeFreeText(messageText);
  const latestReference = /\b(ultim[oa]|mais recente)\b/.test(normalized);
  const baseCommand: BFinanceCommand = {
    ...pendingAction.command,
    action: "update",
    resource: "transaction",
    period: undefined,
    filters: {},
    scope: {
      includeNormalTransactions: true,
      includeCardTransactions: true,
      cardName: null,
      excludeCardTransactions: false,
      paymentMethod: null,
      excludePaymentMethod: null,
    },
    update: {
      ...pendingAction.update,
      reference: latestReference
        ? "latest"
        : (pendingAction.update?.reference ?? null),
      targetText: messageText.trim(),
    },
  };

  let command = normalizeCommandPeriod(messageText, baseCommand, currentDate);
  command = normalizeCommandScope(messageText, command, currentDate);
  command = normalizeCommandFilters(messageText, command, currentDate);

  const money = extractMoney(messageText);
  if (
    money &&
    !command.filters?.amount &&
    normalizeFreeText(messageText)
      .replace(/\b(r\$|rs|reais?)\b/g, "")
      .match(/^[\d.,\s-]+$/)
  ) {
    command.filters = { ...command.filters, amount: Math.abs(money.value) };
  }

  const hasStructuredCriterion = Boolean(
    command.filters?.description ||
    command.filters?.category ||
    (command.filters?.amount !== null &&
      command.filters?.amount !== undefined) ||
    command.period?.isExplicit ||
    command.scope?.cardName ||
    command.scope?.paymentMethod,
  );

  if (!hasStructuredCriterion && !latestReference) {
    command.filters = {
      ...command.filters,
      description: messageText.trim(),
    };
  }

  if (latestReference) {
    command.filters = {
      ...command.filters,
      limit: 1,
      orderBy: "date_desc",
    };
    if (/\b(despesa|gasto|compra)\b/.test(normalized)) {
      command.transactionType = "expense";
    } else if (/\b(receita|entrada|ganho)\b/.test(normalized)) {
      command.transactionType = "income";
    }
  }

  return command;
}

const CLARIFY_PENDING_TTL_MS = 10 * 60 * 1000;

type PendingClarificationAction = {
  type: "clarify_intent";
  originalMessage: string;
  question: string;
  command?: BFinanceCommand;
  expiresAt: string;
};

function createPendingClarificationAction(
  originalMessage: string,
  question: string,
  command?: BFinanceCommand,
): PendingClarificationAction {
  return {
    type: "clarify_intent",
    originalMessage,
    question,
    ...(command ? { command } : {}),
    expiresAt: new Date(Date.now() + CLARIFY_PENDING_TTL_MS).toISOString(),
  };
}

function extractValidPendingClarification(
  pendingAction: { type?: string; [key: string]: unknown } | null,
): PendingClarificationContext | null {
  if (!pendingAction || pendingAction.type !== "clarify_intent") return null;
  const expiresAt =
    typeof pendingAction.expiresAt === "string"
      ? Date.parse(pendingAction.expiresAt)
      : NaN;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null;
  if (
    typeof pendingAction.originalMessage !== "string" ||
    typeof pendingAction.question !== "string"
  ) {
    return null;
  }

  return {
    originalMessage: pendingAction.originalMessage,
    question: pendingAction.question,
    command: isRecord(pendingAction.command)
      ? (pendingAction.command as BFinanceCommand)
      : undefined,
  };
}

function buildPendingDeleteCriteriaCommand(
  pendingAction: PendingDeleteTransactionAction,
  messageText: string,
  currentDate: Date,
): BFinanceCommand {
  const normalized = normalizeFreeText(messageText);
  const latestReference = /\b(ultim[oa]|mais recente)\b/.test(normalized);
  const recentReference = /\b(essa|esse|isso|aquela|aquele|anterior)\b/.test(
    normalized,
  );
  const baseCommand: BFinanceCommand = {
    ...(pendingAction.command ?? { confidence: 0.9 }),
    action: "delete",
    resource: "transaction",
    period: undefined,
    filters: {},
    scope: {
      includeNormalTransactions: true,
      includeCardTransactions: true,
      cardName: null,
      excludeCardTransactions: false,
      paymentMethod: null,
      excludePaymentMethod: null,
    },
    update: {
      reference: latestReference
        ? "latest"
        : recentReference
          ? "recent"
          : null,
    },
  };

  let command = normalizeCommandDelete(messageText, baseCommand);
  command = normalizeCommandPeriod(messageText, command, currentDate);
  command = normalizeCommandScope(messageText, command, currentDate);
  command = normalizeCommandFilters(messageText, command, currentDate);

  const money = extractMoney(messageText);
  if (
    money &&
    money.value > 0 &&
    !command.filters?.amount &&
    !/\b\d{1,2}[/-]\d{1,2}/.test(normalized)
  ) {
    command.filters = { ...command.filters, amount: Math.abs(money.value) };
  }

  const hasStructuredCriterion = Boolean(
    command.filters?.description ||
      command.filters?.category ||
      (command.filters?.amount !== null &&
        command.filters?.amount !== undefined) ||
      command.period?.isExplicit ||
      command.scope?.cardName ||
      command.scope?.paymentMethod,
  );

  if (!hasStructuredCriterion && !latestReference && !recentReference) {
    command.filters = {
      ...command.filters,
      description: messageText.trim(),
    };
  }

  if (
    pendingAction.command?.transactionType &&
    pendingAction.command.transactionType !== "all" &&
    command.transactionType === "all" &&
    !/\b(transacao|transacoes|lancamento|item)\b/.test(normalized)
  ) {
    command.transactionType = pendingAction.command.transactionType;
  }

  return command;
}

function formatResetTime(date: Date): string {
  return date.toLocaleTimeString("pt-BR", {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Sao_Paulo",
  });
}

function getPreviousBFinanceCommand(
  shortTermMemory?: ShortTermMemorySnapshot | null,
): BFinanceCommand | null {
  if (!shortTermMemory) return null;

  for (const turn of [...shortTermMemory.turns].reverse()) {
    if (
      turn.toolName === "bfinance_command" &&
      isRecord(turn.parameters.command)
    ) {
      return turn.parameters.command as BFinanceCommand;
    }
  }

  return null;
}

function getCardSelectionOptions(pendingAction: {
  type?: string;
  [key: string]: unknown;
}): Array<{ index: number; cardName: string }> {
  if (pendingAction.type !== "select_card_for_query") return [];
  if (!Array.isArray(pendingAction.cards)) return [];

  return pendingAction.cards.flatMap((card) => {
    if (!isRecord(card)) return [];
    const index = typeof card.index === "number" ? card.index : null;
    const cardName = typeof card.cardName === "string" ? card.cardName : null;
    return index && cardName ? [{ index, cardName }] : [];
  });
}

function resolveCardSelection(
  messageText: string,
  options: Array<{ index: number; cardName: string }>,
): string | null {
  const normalized = normalizeFreeText(messageText)
    .replace(/^#/, "")
    .replace(/[^a-z0-9]/g, "");
  const selectedIndex = Number(normalized);

  if (Number.isInteger(selectedIndex)) {
    return (
      options.find((option) => option.index === selectedIndex)?.cardName ?? null
    );
  }

  return (
    options.find(
      (option) =>
        normalizeFreeText(option.cardName).replace(/[^a-z0-9]/g, "") ===
        normalized,
    )?.cardName ?? null
  );
}

function commandWithSelectedCard(
  command: BFinanceCommand,
  cardName: string,
): BFinanceCommand {
  return {
    ...command,
    resource: "card_transaction",
    scope: {
      ...(command.scope ?? {
        includeNormalTransactions: false,
        includeCardTransactions: true,
      }),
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
          cardName: command.data.cardName ?? cardName,
          paymentMethod: command.data.paymentMethod ?? "credit_card",
        }
      : command.data,
  };
}

async function handleCardSelectionPendingAction(
  pendingAction: { type?: string; [key: string]: unknown },
  userId: string,
  fromPhoneNumber: string,
  messageText: string,
  messageId?: string,
): Promise<boolean> {
  const options = getCardSelectionOptions(pendingAction);
  const command = isRecord(pendingAction.command)
    ? (pendingAction.command as BFinanceCommand)
    : null;

  if (!command || options.length === 0) {
    await clearPendingAction(fromPhoneNumber);
    return false;
  }

  const selectedCard = resolveCardSelection(messageText, options);

  if (!selectedCard) {
    if (
      clearlyStartsNewCommand(messageText) ||
      /^\s*(quais?|faturas?)\b/i.test(messageText)
    ) {
      await clearPendingAction(fromPhoneNumber);
      return false;
    }

    const reply = [
      "Não encontrei esse cartão na lista. Responda com o número ou o nome do cartão:",
      "",
      ...options.map((option) => `${option.index}. ${option.cardName}`),
    ].join("\n");
    await sendWhatsAppMessage(fromPhoneNumber, reply);
    await updateSessionHistory(fromPhoneNumber, "assistant", reply);
    return true;
  }

  const selectedCommand = commandWithSelectedCard(command, selectedCard);
  const sourceMessageText =
    typeof pendingAction.sourceMessageText === "string"
      ? pendingAction.sourceMessageText
      : messageText;
  const commandResult = await executeBFinanceCommand({
    userId,
    command: selectedCommand,
    messageText: sourceMessageText,
    phoneNumber: fromPhoneNumber,
    whatsappMessageId: messageId,
  });

  if (
    commandResult.success &&
    commandResult.kind === "ready_message" &&
    commandResult.pendingAction
  ) {
    await setPendingAction(fromPhoneNumber, commandResult.pendingAction);
  } else if (
    commandResult.success &&
    commandResult.kind === "transaction_list" &&
    commandResult.items.length > 0
  ) {
    await setPendingAction(
      fromPhoneNumber,
      createQuerySelectionAction(commandResult.items),
    );
  } else {
    await clearPendingAction(fromPhoneNumber);
  }

  if (commandResult.success && commandResult.kind === "transaction_created") {
    await rememberTransactionTarget(fromPhoneNumber, commandResult.item);
  }

  if (
    commandResult.success &&
    commandResult.kind === "ready_message" &&
    commandResult.updatedItem
  ) {
    await rememberTransactionTarget(fromPhoneNumber, commandResult.updatedItem);
  } else if (
    commandResult.success &&
    commandResult.kind === "ready_message" &&
    isPendingUpdateTransactionAction(commandResult.pendingAction) &&
    commandResult.pendingAction.target
  ) {
    await rememberTransactionTarget(
      fromPhoneNumber,
      commandResult.pendingAction.target,
    );
  }

  const reply = formatBFinanceResponse(commandResult);
  await sendWhatsAppMessage(fromPhoneNumber, reply);
  rememberShortTermTopic(fromPhoneNumber, {
    toolName: "bfinance_command",
    parameters: { command: selectedCommand },
    userMessage: messageText,
    assistantReply: reply,
  });
  await updateSessionHistory(fromPhoneNumber, "assistant", reply);
  return true;
}

async function handleTransactionFieldClarification(
  pendingAction: { type?: string; [key: string]: unknown },
  userId: string,
  fromPhoneNumber: string,
  messageText: string,
  messageId?: string,
): Promise<boolean> {
  const field = pendingAction.field;
  const command = isRecord(pendingAction.command)
    ? (pendingAction.command as BFinanceCommand)
    : null;
  const sourceMessageText = typeof pendingAction.sourceMessageText === "string"
    ? pendingAction.sourceMessageText
    : messageText;
  const rawOptions = Array.isArray(pendingAction.options) ? pendingAction.options : [];
  const options: TransactionValidationOption[] = rawOptions.flatMap((item) => {
    if (!isRecord(item) || typeof item.value !== "string" || typeof item.label !== "string") return [];
    const aliases = Array.isArray(item.aliases)
      ? item.aliases.filter((alias): alias is string => typeof alias === "string")
      : undefined;
    return [{ value: item.value, label: item.label, ...(aliases ? { aliases } : {}) }];
  });

  if (!command || options.length === 0 || !["cardName", "paymentMethod", "category"].includes(String(field))) {
    await clearPendingAction(fromPhoneNumber);
    return false;
  }

  const normalizedAnswer = normalizeFreeText(messageText).replace(/^#/, "").replace(/[^a-z0-9]/g, "");
  const selectionIndex = Number(normalizedAnswer);
  const selectedOption = Number.isInteger(selectionIndex) && selectionIndex > 0
    ? options[selectionIndex - 1]
    : null;
  const resolution = selectedOption
    ? { status: "matched" as const, option: selectedOption }
    : resolveClosestOption(messageText, options);

  if (resolution.status !== "matched") {
    const reply = [
      "Não consegui identificar a opção. Responda com o número ou o nome:",
      "",
      ...options.map((option, index) => `${index + 1}. ${option.label}`),
      "",
      "Se preferir, envie *cancelar*.",
    ].join("\n");
    await setPendingAction(fromPhoneNumber, pendingAction);
    await sendWhatsAppMessage(fromPhoneNumber, reply);
    await updateSessionHistory(fromPhoneNumber, "assistant", reply);
    return true;
  }

  const value = resolution.option.value;
  const nextCommand: BFinanceCommand = {
    ...command,
    data: {
      ...command.data,
      ...(field === "cardName" ? { cardName: value, paymentMethod: "credit_card" } : {}),
      ...(field === "paymentMethod" ? { paymentMethod: value } : {}),
      ...(field === "category" ? { category: value, categoryValidated: true } : {}),
    },
    ...(field === "cardName" || (field === "paymentMethod" && value === "credit_card")
      ? {
          resource: "card_transaction",
          scope: {
            ...(command.scope ?? { includeNormalTransactions: false, includeCardTransactions: true }),
            includeNormalTransactions: false,
            includeCardTransactions: true,
            cardName: field === "cardName" ? value : command.scope?.cardName ?? null,
            paymentMethod: "credit_card",
            excludeCardTransactions: false,
          },
        }
      : {}),
  };

  const result = await executeBFinanceCommand({
    userId,
    command: nextCommand,
    messageText: sourceMessageText,
    phoneNumber: fromPhoneNumber,
    whatsappMessageId: messageId,
  });
  if (result.success && result.kind === "ready_message" && result.pendingAction) {
    await setPendingAction(fromPhoneNumber, result.pendingAction);
  } else {
    await clearPendingAction(fromPhoneNumber);
  }
  if (result.success && result.kind === "transaction_created") {
    await rememberTransactionTarget(fromPhoneNumber, result.item);
  }
  const reply = formatBFinanceResponse(result);
  await sendWhatsAppMessage(fromPhoneNumber, reply);
  rememberShortTermTopic(fromPhoneNumber, {
    toolName: "bfinance_command",
    parameters: { command: nextCommand },
    userMessage: sourceMessageText,
    assistantReply: reply,
  });
  await updateSessionHistory(fromPhoneNumber, "assistant", reply);
  return true;
}

async function handlePendingActionIfApplicable(
  pendingAction: { type?: string; [key: string]: unknown },
  userId: string,
  fromPhoneNumber: string,
  messageText: string,
  messageId?: string,
  recentTransaction?: RecentTransactionReference | null,
): Promise<{
  handled: boolean;
  pendingClarification?: PendingClarificationContext | null;
}> {
  if (pendingAction.type === "clarify_intent") {
    if (isCancelPendingResponse(messageText)) {
      await clearPendingAction(fromPhoneNumber);
      const reply = "Ação cancelada.";
      await sendWhatsAppMessage(fromPhoneNumber, reply);
      await updateSessionHistory(fromPhoneNumber, "assistant", reply);
      return { handled: true };
    }

    const clarification = extractValidPendingClarification(pendingAction);
    await clearPendingAction(fromPhoneNumber);
    if (
      !clarification ||
      clearlyStartsNewCommand(messageText) ||
      resolveFastRoute(messageText).type !== "none"
    ) {
      return { handled: false, pendingClarification: null };
    }

    return { handled: false, pendingClarification: clarification };
  }

  if (isCancelPendingResponse(messageText)) {
    await clearPendingAction(fromPhoneNumber);
    const reply = "Ação cancelada.";
    await sendWhatsAppMessage(fromPhoneNumber, reply);
    await updateSessionHistory(fromPhoneNumber, "assistant", reply);
    return { handled: true };
  }

  if (pendingAction.type === "clarify_transaction_field") {
    const handled = await handleTransactionFieldClarification(
      pendingAction,
      userId,
      fromPhoneNumber,
      messageText,
      messageId,
    );
    return { handled };
  }

  if (pendingAction.type === "select_card_for_query") {
    const handled = await handleCardSelectionPendingAction(
      pendingAction,
      userId,
      fromPhoneNumber,
      messageText,
      messageId,
    );
    return { handled };
  }

  if (pendingAction.type === "select_bill_for_payment") {
    if (clearlyStartsNewCommand(messageText)) {
      await clearPendingAction(fromPhoneNumber);
      return { handled: false };
    }

    const billResult = await confirmBillSelection(
      userId,
      pendingAction as unknown as PendingBillSelectionAction,
      messageText,
    );
    if (!billResult.keepPending) {
      await clearPendingAction(fromPhoneNumber);
    }
    await sendWhatsAppMessage(fromPhoneNumber, billResult.message);
    await updateSessionHistory(fromPhoneNumber, "assistant", billResult.message);
    return { handled: true };
  }

  if (pendingAction.type === "delete_transaction_flow") {
    if (clearlyStartsNewCommand(messageText)) {
      await clearPendingAction(fromPhoneNumber);
      return { handled: false };
    }

    const deleteState = await handleDeleteTransactionPendingAction(
      userId,
      pendingAction,
      messageText,
    );

    if (deleteState.needsCriteria && isPendingDeleteTransactionAction(deleteState.pendingAction ?? pendingAction)) {
      const activePending = (deleteState.pendingAction ?? pendingAction) as PendingDeleteTransactionAction;
      const command = buildPendingDeleteCriteriaCommand(
        activePending,
        messageText,
        getBrasiliaDate(),
      );
      const commandResult = await executeBFinanceCommand({
        userId,
        command,
        messageText,
        phoneNumber: fromPhoneNumber,
        recentTransaction,
        whatsappMessageId: messageId,
      });

      if (
        commandResult.success &&
        commandResult.kind === "ready_message" &&
        commandResult.pendingAction
      ) {
        await setPendingAction(fromPhoneNumber, commandResult.pendingAction);
      } else {
        await clearPendingAction(fromPhoneNumber);
      }

      const reply = formatBFinanceResponse(commandResult);
      await sendWhatsAppMessage(fromPhoneNumber, reply);
      const memorySnapshot = rememberShortTermTopic(fromPhoneNumber, {
        toolName: "bfinance_command",
        parameters: { command },
        userMessage: messageText,
        assistantReply: reply,
      });
      saveShortTermMemorySnapshot(fromPhoneNumber, memorySnapshot).catch(console.error);
      await updateSessionHistory(fromPhoneNumber, "assistant", reply);
      return { handled: true };
    }

    if (deleteState.pendingAction) {
      await setPendingAction(fromPhoneNumber, deleteState.pendingAction);
    } else {
      await clearPendingAction(fromPhoneNumber);
    }

    if (
      deleteState.deletedTarget &&
      recentTransaction?.id === deleteState.deletedTarget.id
    ) {
      await clearLastTransactionReference(fromPhoneNumber);
    }

    await sendWhatsAppMessage(fromPhoneNumber, deleteState.message);
    await updateSessionHistory(fromPhoneNumber, "assistant", deleteState.message);
    return { handled: true };
  }

  if (pendingAction.type === "select_transaction_from_query") {
    if (!isPendingQueryTransactionSelectionAction(pendingAction)) {
      await clearPendingAction(fromPhoneNumber);
      const reply =
        "Essa lista foi criada em uma versão anterior. Faça a consulta novamente.";
      await sendWhatsAppMessage(fromPhoneNumber, reply);
      await updateSessionHistory(fromPhoneNumber, "assistant", reply);
      return { handled: true };
    }

    if (!isNumericSelectionResponse(messageText)) {
      await clearPendingAction(fromPhoneNumber);
      return { handled: false };
    }

    const selection = resolveQueryTransactionSelection(
      pendingAction,
      messageText,
    );

    if (selection.expired) {
      await clearPendingAction(fromPhoneNumber);
      const reply = "Essa lista expirou. Faça a consulta novamente.";
      await sendWhatsAppMessage(fromPhoneNumber, reply);
      await updateSessionHistory(fromPhoneNumber, "assistant", reply);
      return { handled: true };
    }

    if (!selection.valid || !selection.target) {
      const candidates = pendingAction.candidates;
      const reply = [
        "Número inválido. Escolha um item da lista ou envie “cancelar”.",
        candidates.length > 0
          ? `Use um número entre 1 e ${candidates.length}.`
          : null,
      ]
        .filter(Boolean)
        .join("\n");
      await sendWhatsAppMessage(fromPhoneNumber, reply);
      await updateSessionHistory(fromPhoneNumber, "assistant", reply);
      return { handled: true };
    }

    await rememberTransactionTarget(fromPhoneNumber, selection.target);
    const result = await beginUpdateForTarget(userId, selection.target);
    if (result.pendingAction) {
      await setPendingAction(fromPhoneNumber, result.pendingAction);
    } else {
      await clearPendingAction(fromPhoneNumber);
    }
    await sendWhatsAppMessage(fromPhoneNumber, result.message);
    await updateSessionHistory(fromPhoneNumber, "assistant", result.message);
    return { handled: true };
  }

  if (pendingAction.type === "update_transaction") {
    if (clearlyStartsNewCommand(messageText)) {
      await clearPendingAction(fromPhoneNumber);
      return { handled: false };
    }

    if (
      isPendingUpdateTransactionAction(pendingAction) &&
      pendingAction.step === "criteria"
    ) {
      const pendingState = await handleUpdateTransactionPendingAction(
        userId,
        pendingAction,
        messageText,
      );
      if (!pendingState.needsCriteria) {
        await clearPendingAction(fromPhoneNumber);
        await sendWhatsAppMessage(fromPhoneNumber, pendingState.message);
        await updateSessionHistory(
          fromPhoneNumber,
          "assistant",
          pendingState.message,
        );
        return { handled: true };
      }

      const command = buildPendingUpdateCriteriaCommand(
        pendingAction,
        messageText,
        getBrasiliaDate(),
      );

      if (!command) {
        await clearPendingAction(fromPhoneNumber);
        return { handled: false };
      }

      const commandResult = await executeBFinanceCommand({
        userId,
        command,
        messageText,
        phoneNumber: fromPhoneNumber,
        whatsappMessageId: messageId,
      });

      if (
        commandResult.success &&
        commandResult.kind === "ready_message" &&
        commandResult.pendingAction
      ) {
        await setPendingAction(fromPhoneNumber, commandResult.pendingAction);
      } else {
        await clearPendingAction(fromPhoneNumber);
      }

      if (
        commandResult.success &&
        commandResult.kind === "ready_message" &&
        commandResult.updatedItem
      ) {
        await rememberTransactionTarget(
          fromPhoneNumber,
          commandResult.updatedItem,
        );
      }

      const reply = formatBFinanceResponse(commandResult);
      await sendWhatsAppMessage(fromPhoneNumber, reply);
      await updateSessionHistory(fromPhoneNumber, "assistant", reply);
      return { handled: true };
    }

    const result = await handleUpdateTransactionPendingAction(
      userId,
      pendingAction,
      messageText,
    );

    if (result.pendingAction) {
      await setPendingAction(fromPhoneNumber, result.pendingAction);
    } else {
      await clearPendingAction(fromPhoneNumber);
    }

    const rememberedTarget =
      result.updatedTarget ?? result.pendingAction?.target;
    if (rememberedTarget) {
      await rememberTransactionTarget(fromPhoneNumber, rememberedTarget);
    }

    await sendWhatsAppMessage(fromPhoneNumber, result.message);
    await updateSessionHistory(fromPhoneNumber, "assistant", result.message);
    return { handled: true };
  }

  if (!isPendingActionResponse(messageText)) {
    await clearPendingAction(fromPhoneNumber);
    return { handled: false };
  }

  if (
    pendingAction.type === "delete_transaction" ||
    pendingAction.type === "delete_card_transaction" ||
    pendingAction.type === "delete_transaction_multiple" ||
    pendingAction.type === "delete_card_transaction_multiple"
  ) {
    const reply = await confirmDeleteTool.execute({
      userId,
      pendingAction,
      confirmation: messageText,
    });
    await clearPendingAction(fromPhoneNumber);
    await sendWhatsAppMessage(fromPhoneNumber, reply);
    await updateSessionHistory(fromPhoneNumber, "assistant", reply);
    return { handled: true };
  }

  if (pendingAction.type === "find_transaction_multiple") {
    const selection = resolveFindTransactionSelection(
      pendingAction,
      messageText,
    );

    if (selection.shouldClear) {
      await clearPendingAction(fromPhoneNumber);
    }

    await sendWhatsAppMessage(fromPhoneNumber, selection.message);
    await updateSessionHistory(fromPhoneNumber, "assistant", selection.message);
    return { handled: true };
  }

  await clearPendingAction(fromPhoneNumber);
  return { handled: false };
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");

  if (mode === "subscribe" && token === VERIFY_TOKEN) {
    console.log("Webhook verificado com sucesso!");
    return new Response(challenge, { status: 200 });
  }

  console.warn("Falha na verificacao do webhook. Token invalido.");
  return NextResponse.json({ error: "Forbidden" }, { status: 403 });
}

export async function POST(req: Request) {
  let currentMessageId: string | undefined;
  const requestStartedAt = Date.now();

  try {
    const data = await req.json();
    const messageEntry = data?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];

    if (!messageEntry) {
      return NextResponse.json({ status: "ignored" });
    }

    currentMessageId = messageEntry.id;
    const messageTimestamp = messageEntry.timestamp;
    const fromPhoneNumber = messageEntry.from;

    if (!fromPhoneNumber) {
      return NextResponse.json({ status: "ignored_no_sender" });
    }

    // Marca como lido na Meta em segundo plano (tracinhos azuis imediatos para o usuário)
    if (currentMessageId) {
      markWhatsAppMessageAsRead(currentMessageId).catch(console.error);
    }

    // 0. Interceptação ultra-rápida do PING (sem bloqueio de Firestore, responde em milissegundos)
    const initialText = messageEntry.type === "text" ? messageEntry.text?.body?.trim() : "";
    if (initialText && /^!?ping\b/i.test(initialText)) {
      const pingMs = Date.now() - requestStartedAt;
      await sendWhatsAppMessage(
        fromPhoneNumber,
        `🏓 *Pong!*\n⏱️ *Tempo de processamento:* ${pingMs}ms\n⚡ *Status:* Online e veloz!\n🚀 *Motor:* Fast-Path Instantâneo`,
      );
      return NextResponse.json({
        status: "success",
        type: "fast_ping",
        latencyMs: pingMs,
      });
    }

    if (isMessageStale(messageTimestamp)) {
      console.warn(
        `[WhatsApp Webhook] Mensagem ignorada por ser muito antiga: id=${currentMessageId}, timestamp=${messageTimestamp}`,
      );
      return NextResponse.json(
        { status: "ignored_stale_message", messageId: currentMessageId },
        { status: 200 },
      );
    }

    const lock = await acquireMessageLock(currentMessageId, {
      phoneNumber: fromPhoneNumber,
      messageTimestamp,
      messageType: messageEntry.type,
    });

    if (!lock.shouldProcess) {
      console.warn(
        `[WhatsApp Webhook] Mensagem duplicada ignorada: id=${currentMessageId}, reason=${lock.reason}`,
      );
      return NextResponse.json(
        {
          status: "already_processed",
          reason: lock.reason,
          messageId: currentMessageId,
        },
        { status: 200 },
      );
    }

    const userId = await getUserIdByPhone(fromPhoneNumber);
    if (!userId) {
      console.warn(
        `Mensagem recebida de numero nao cadastrado: ${fromPhoneNumber}`,
      );
      await sendWhatsAppMessage(
        fromPhoneNumber,
        "Olá! Não encontramos nenhuma conta associada a este número no B-Finances. Cadastre seu telefone no aplicativo para usar o bot do WhatsApp.",
      );
      if (currentMessageId) {
        await markMessageCompleted(currentMessageId, {
          action: "unregistered_user",
        });
      }
      return NextResponse.json({
        status: "error",
        error: "Unregistered phone number",
      });
    }

    const rateLimit = await checkRateLimit(fromPhoneNumber);
    if (!rateLimit.allowed) {
      await sendWhatsAppMessage(
        fromPhoneNumber,
        `Você atingiu o limite de ${rateLimit.limit} mensagens por hora. Tente novamente após ${formatResetTime(rateLimit.resetAt)}.`,
      );
      if (currentMessageId) {
        await markMessageCompleted(currentMessageId, {
          userId,
          action: "rate_limited",
        });
      }
      return NextResponse.json({ status: "rate_limited" });
    }

    let messageText = "";

    if (messageEntry.type === "text") {
      messageText = messageEntry.text?.body?.trim() || "";
    }

    if (messageEntry.type === "audio") {
      const mediaId = messageEntry.audio?.id;
      if (!mediaId) {
        return NextResponse.json({ status: "audio_without_media_id" });
      }

      console.log("Recebido audio:", mediaId);
      const { buffer, mimeType } = await downloadWhatsAppAudio(mediaId);
      messageText = (await transcribeAudio(buffer, mimeType)).trim();
      console.log("Transcricao:", messageText);

      if (!messageText) {
        await sendWhatsAppMessage(
          fromPhoneNumber,
          "Não consegui compreender o áudio. Poderia enviar novamente ou digitar sua mensagem?",
        );
        if (currentMessageId) {
          await markMessageCompleted(currentMessageId, {
            userId,
            action: "audio_empty_transcription",
          });
        }
        return NextResponse.json({ status: "audio_empty_transcription" });
      }
    }

    if (!messageText) {
      return NextResponse.json({ status: "unsupported_or_empty_message" });
    }

    // Busca a sessão uma única vez para pendingAction e histórico (elimina múltiplas leituras ao Firestore)
    const session = await getSession(fromPhoneNumber);
    const pendingAction = session?.pendingAction || null;
    const shortTermMemory =
      hydrateShortTermMemory(fromPhoneNumber, session?.shortTermMemory) ??
      getShortTermMemory(fromPhoneNumber);
    const recentTransaction =
      await getLastTransactionReference(fromPhoneNumber);

    // Registra mensagem do usuário em segundo plano (não bloqueia o tempo de resposta)
    updateSessionHistory(fromPhoneNumber, "user", messageText).catch(console.error);

    let pendingClarification: PendingClarificationContext | null = null;
    if (pendingAction) {
      const pendingResult = await handlePendingActionIfApplicable(
        pendingAction,
        userId,
        fromPhoneNumber,
        messageText,
        currentMessageId,
        recentTransaction,
      );

      if (pendingResult.handled) {
        if (currentMessageId) {
          markMessageCompleted(currentMessageId, {
            userId,
            action: "pending_action",
          }).catch(console.error);
        }
        return NextResponse.json({ status: "success" });
      }

      pendingClarification = pendingResult.pendingClarification ?? null;
    }

    // 1. Fast-Route Determinístico (Tier 1: 0ms de IA): Ping, Saudações, Menu e Consultas Diretas
    const fastRoute = !pendingClarification
      ? resolveFastRoute(messageText, requestStartedAt)
      : { type: "none" as const };
    if (fastRoute.type === "instant_reply") {
      await sendWhatsAppMessage(fromPhoneNumber, fastRoute.message);
      updateSessionHistory(fromPhoneNumber, "assistant", fastRoute.message).catch(console.error);
      if (currentMessageId) {
        markMessageCompleted(currentMessageId, {
          userId,
          action: "fast_instant_reply",
        }).catch(console.error);
      }
      return NextResponse.json({
        status: "success",
        type: "fast_instant_reply",
        latencyMs: Date.now() - requestStartedAt,
      });
    }

    const currentDate = getBrasiliaDate();
    let interpretedCommand: BFinanceCommand;
    let conversationHistory = "";
    let previousCommand: BFinanceCommand | null = null;

    if (fastRoute.type === "command") {
      interpretedCommand = fastRoute.command;
    } else {
      conversationHistory = buildHistoryString(
        session?.history,
        messageText,
      );
      previousCommand = getPreviousBFinanceCommand(shortTermMemory);
      interpretedCommand = await interpretBFinanceCommand({
        messageText,
        conversationHistory,
        shortTermMemory,
        recentTransaction,
        pendingClarification,
        skipLocalFastPath: Boolean(pendingClarification),
        currentDate,
        maxGenerationTimeMs: Math.max(
          MIN_INTERPRETER_BUDGET_MS,
          REQUEST_AI_BUDGET_MS - (Date.now() - requestStartedAt),
        ),
      });
    }
    const normalizerContext = { previousCommand };

    let command = normalizeCommandUpdate(messageText, interpretedCommand);
    command = normalizeCommandDelete(messageText, command);
    const targetMessageText =
      command.action === "update"
        ? (command.update?.targetText ?? "")
        : messageText;

    command = normalizeCommandResource(targetMessageText, command);

    command = normalizeCommandPeriod(
      targetMessageText,
      command,
      currentDate,
      normalizerContext,
    );
    command = normalizeCommandScope(
      targetMessageText,
      command,
      currentDate,
      normalizerContext,
    );
    command = normalizeCommandFilters(
      targetMessageText,
      command,
      currentDate,
      normalizerContext,
    );
    command = normalizeCommandCategory(messageText, command);
    command = normalizeCommandInstallments(messageText, command);

    console.log("B-Finances command:", JSON.stringify(command));

    const commandResult = await executeBFinanceCommand({
      userId,
      command,
      messageText,
      conversationHistory,
      phoneNumber: fromPhoneNumber,
      recentTransaction,
      whatsappMessageId: currentMessageId,
    });

    if (
      commandResult.success &&
      commandResult.kind === "ready_message" &&
      commandResult.pendingAction
    ) {
      await setPendingAction(fromPhoneNumber, commandResult.pendingAction);
    } else if (
      commandResult.success &&
      commandResult.kind === "transaction_list" &&
      commandResult.items.length > 0
    ) {
      await setPendingAction(
        fromPhoneNumber,
        createQuerySelectionAction(commandResult.items),
      );
    } else if (!commandResult.success && commandResult.kind === "clarification") {
      await setPendingAction(
        fromPhoneNumber,
        createPendingClarificationAction(
          messageText,
          commandResult.message,
          command,
        ),
      );
    }

    if (commandResult.success && commandResult.kind === "transaction_created") {
      await rememberTransactionTarget(fromPhoneNumber, commandResult.item);
    }

    if (
      commandResult.success &&
      commandResult.kind === "ready_message" &&
      commandResult.updatedItem
    ) {
      await rememberTransactionTarget(
        fromPhoneNumber,
        commandResult.updatedItem,
      );
    } else if (
      commandResult.success &&
      commandResult.kind === "ready_message" &&
      isPendingUpdateTransactionAction(commandResult.pendingAction) &&
      commandResult.pendingAction.target
    ) {
      await rememberTransactionTarget(
        fromPhoneNumber,
        commandResult.pendingAction.target,
      );
    }

    const reply = formatBFinanceResponse(commandResult);
    await sendWhatsAppMessage(fromPhoneNumber, reply);

    const updatedMemory = rememberShortTermTopic(fromPhoneNumber, {
      toolName: "bfinance_command",
      parameters: { command },
      userMessage: messageText,
      assistantReply: reply,
    });
    saveShortTermMemorySnapshot(fromPhoneNumber, updatedMemory).catch(console.error);

    updateSessionHistory(fromPhoneNumber, "assistant", reply).catch(console.error);

    if (currentMessageId) {
      markMessageCompleted(currentMessageId, {
        userId,
        action: command.action,
        transactionId:
          commandResult.success && "item" in commandResult
            ? commandResult.item?.id
            : undefined,
      }).catch(console.error);
    }

    return NextResponse.json({ status: "success" });
  } catch (error) {
    console.error("Erro no processamento:", error);
    if (currentMessageId) {
      await markMessageFailed(currentMessageId, error);
    }
    return NextResponse.json(
      {
        status: "error_handled",
        error: error instanceof Error ? error.message : "Internal Error",
      },
      { status: 200 },
    );
  }
}
