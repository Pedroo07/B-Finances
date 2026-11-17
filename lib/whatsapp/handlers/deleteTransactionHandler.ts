import { deleteCardTransaction } from "@/lib/services/admin/cardTransactionsAdmin";
import { deleteTransaction } from "@/lib/services/admin/transactionsAdmin";
import type { BFinanceCommand } from "@/lib/whatsapp/commands/types";
import type { UpdateTransactionTarget } from "./updateTransactionHandler";
import {
  isCancellationMessage,
  selectCandidate,
} from "./updateTransactionFlow";

export const DELETE_PENDING_ACTION_VERSION = 1;
export const DELETE_PENDING_ACTION_TTL_MS = 15 * 60 * 1000;

export type PendingDeleteTransactionAction = {
  type: "delete_transaction_flow";
  version: typeof DELETE_PENDING_ACTION_VERSION;
  step: "criteria" | "select" | "confirm";
  candidates?: UpdateTransactionTarget[];
  target?: UpdateTransactionTarget;
  command?: BFinanceCommand;
  expiresAt: string;
};

export type DeletePendingResult = {
  message: string;
  pendingAction?: PendingDeleteTransactionAction;
  completed: boolean;
  deletedTarget?: UpdateTransactionTarget;
  needsCriteria?: boolean;
};

function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[.!?]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isTarget(value: unknown): value is UpdateTransactionTarget {
  if (!value || typeof value !== "object") return false;
  const target = value as Partial<UpdateTransactionTarget>;
  return (
    typeof target.id === "string" &&
    (target.source === "transaction" || target.source === "card_transaction") &&
    typeof target.description === "string" &&
    typeof target.date === "string" &&
    typeof target.amount === "number" &&
    (target.type === "expense" || target.type === "income")
  );
}

function newExpiry(): string {
  return new Date(Date.now() + DELETE_PENDING_ACTION_TTL_MS).toISOString();
}

function isExpired(expiresAt: string): boolean {
  const expiresAtMs = Date.parse(expiresAt);
  return !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now();
}

function formatCurrency(value: number): string {
  return new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(Math.abs(value));
}

function formatDisplayDate(value: string): string {
  const [year, month, day] = value.split("-");
  return year && month && day ? `${day}/${month}/${year}` : value;
}

function formatOrigin(target: UpdateTransactionTarget): string {
  if (target.source === "card_transaction") {
    return target.cardName ? `Cartão ${target.cardName}` : "Cartão de crédito";
  }
  if (target.paymentMethod === "pix") return "Pix";
  if (target.paymentMethod === "debit") return "Débito";
  if (target.paymentMethod === "cash") return "Dinheiro";
  return "Conta";
}

function formatTypeLabel(type: "expense" | "income"): string {
  return type === "income" ? "Receita" : "Despesa";
}

export function createPendingDeleteAction(
  action: Omit<
    PendingDeleteTransactionAction,
    "type" | "version" | "expiresAt"
  >,
): PendingDeleteTransactionAction {
  return {
    type: "delete_transaction_flow",
    version: DELETE_PENDING_ACTION_VERSION,
    expiresAt: newExpiry(),
    ...action,
  };
}

export function isPendingDeleteTransactionAction(
  value: unknown,
): value is PendingDeleteTransactionAction {
  if (!value || typeof value !== "object") return false;
  const action = value as Partial<PendingDeleteTransactionAction>;
  return (
    action.type === "delete_transaction_flow" &&
    action.version === DELETE_PENDING_ACTION_VERSION &&
    typeof action.expiresAt === "string" &&
    ["criteria", "select", "confirm"].includes(action.step ?? "") &&
    (!action.target || isTarget(action.target)) &&
    (!action.candidates ||
      (Array.isArray(action.candidates) && action.candidates.every(isTarget)))
  );
}

export function isPositiveDeleteConfirmation(messageText: string): boolean {
  const normalized = normalizeText(messageText);
  return /^(sim|s|confirmar|confirmo|pode apagar|pode deletar|pode excluir|pode sim|apagar|excluir|deletar|ok|beleza|isso|positivo|manda|vai|pode)$/.test(
    normalized,
  );
}

export function isNegativeDeleteConfirmation(messageText: string): boolean {
  return (
    isCancellationMessage(messageText) ||
    /^(nao|n|nao quero|nao apagar|nao excluir|negativo|pare|para)$/.test(
      normalizeText(messageText),
    )
  );
}

export function buildDeleteSingleConfirmationMessage(
  target: UpdateTransactionTarget,
): string {
  return [
    "🗑️ *Confirmar exclusão?*",
    "",
    `📝 ${target.description}`,
    `💰 ${formatCurrency(target.amount)} · ${formatTypeLabel(target.type)}`,
    `📅 ${formatDisplayDate(target.date)} · ${formatOrigin(target)}`,
    "",
    '_Responda "sim" para confirmar ou "não" para cancelar._',
  ].join("\n");
}

export function buildDeleteSelectionMessage(
  candidates: UpdateTransactionTarget[],
): string {
  return [
    `🔍 Encontrei ${candidates.length} transações:`,
    "",
    ...candidates.map(
      (item, index) =>
        `${index + 1}. ${item.description} — ${formatCurrency(item.amount)} (${formatTypeLabel(item.type)}) — ${formatDisplayDate(item.date)} · ${formatOrigin(item)}`,
    ),
    "",
    "_Qual você deseja excluir? Responda com o número ou o nome (ou envie \"cancelar\")._",
  ].join("\n");
}

export async function deleteTargetTransaction(
  userId: string,
  target: UpdateTransactionTarget,
): Promise<void> {
  if (target.source === "card_transaction") {
    await deleteCardTransaction(userId, target.id);
    return;
  }
  await deleteTransaction(userId, target.id);
}

export async function handleDeleteTransactionPendingAction(
  userId: string,
  pendingAction: unknown,
  messageText: string,
): Promise<DeletePendingResult> {
  if (!isPendingDeleteTransactionAction(pendingAction)) {
    return {
      completed: true,
      message:
        "Esta exclusão foi iniciada em uma versão anterior. Solicite a exclusão novamente.",
    };
  }

  if (isExpired(pendingAction.expiresAt)) {
    return {
      completed: true,
      message: "A exclusão expirou. Solicite a exclusão novamente.",
    };
  }

  if (isNegativeDeleteConfirmation(messageText)) {
    return {
      completed: true,
      message: "❌ Exclusão cancelada.",
    };
  }

  if (pendingAction.step === "criteria") {
    return {
      completed: false,
      needsCriteria: true,
      message: "",
      pendingAction,
    };
  }

  if (pendingAction.step === "select") {
    const candidates = pendingAction.candidates ?? [];
    const target = selectCandidate(candidates, messageText);
    if (target) {
      return {
        completed: false,
        message: buildDeleteSingleConfirmationMessage(target),
        pendingAction: createPendingDeleteAction({
          step: "confirm",
          target,
          command: pendingAction.command,
        }),
      };
    }

    const isPureNumber = /^\s*#?\d+\s*$/.test(messageText);
    if (!isPureNumber) {
      return {
        completed: false,
        needsCriteria: true,
        message: "",
        pendingAction: createPendingDeleteAction({
          step: "criteria",
          command: pendingAction.command,
        }),
      };
    }

    return {
      completed: false,
      message: `Número inválido.\n\n${buildDeleteSelectionMessage(candidates)}`,
      pendingAction,
    };
  }

  const target = pendingAction.target;
  if (!target) {
    return {
      completed: true,
      message:
        "Não encontrei a transação que deveria ser excluída. Tente novamente.",
    };
  }

  if (isPositiveDeleteConfirmation(messageText)) {
    await deleteTargetTransaction(userId, target);
    return {
      completed: true,
      deletedTarget: target,
      message: `✅ Transação "${target.description}" (${formatCurrency(target.amount)}) excluída com sucesso!`,
    };
  }

  return {
    completed: false,
    message: `Não entendi sua resposta. Responda *sim* para excluir "${target.description}" (${formatCurrency(target.amount)}) ou *não* para cancelar.`,
    pendingAction,
  };
}
