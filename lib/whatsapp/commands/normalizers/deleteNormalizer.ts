import { findCreditCardNameInText } from "@/lib/creditCards/catalog";
import { extractMoney, MONEY_VALUE_PATTERN } from "../../utils/moneyParser";
import type { BFinanceCommand, BFinanceTransactionType } from "../types";

function normalizeText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

const DELETE_PREFIX =
  /^\s*(?:(?:por\s+favor|favor)[,;:\s]*)?(?:(?:quero|gostaria\s+de|preciso|pode|poderia|consegue)\s+)?(?:que\s+(?:voc[eê]\s+)?)?(?:apague|apagar|apaga|delete|deletar|deleta|exclua|excluir|exclui|remova|remover|remove|tire|tirar|tira|desfaca|desfazer|desfaz|estorne|estornar|estorna|cancele|cancelar|cancela)\b[\s,:;-]*/iu;

const GENERIC_DELETE_PLACEHOLDERS = new Set([
  "isso",
  "isto",
  "essa",
  "esse",
  "aquela",
  "aquele",
  "mesma",
  "mesmo",
  "anterior",
  "ultima",
  "ultimo",
  "mais recente",
  "recente",
  "transacao",
  "despesa",
  "gasto",
  "compra",
  "receita",
  "entrada",
  "ganho",
  "lancamento",
  "item",
  "movimentacao",
  "ultima transacao",
  "ultimo gasto",
  "ultima despesa",
  "ultima receita",
  "ultima compra",
  "ultimo lancamento",
]);

function inferDeleteTransactionType(
  normalized: string,
): BFinanceTransactionType | null {
  if (/\b(despesas?|gastos?|compras?|saidas?)\b/.test(normalized)) {
    return "expense";
  }
  if (/\b(receitas?|entradas?|ganhos?|lucros?)\b/.test(normalized)) {
    return "income";
  }
  if (
    /\b(transacoes|transacao|lancamentos?|movimentacoes?|itens?)\b/.test(
      normalized,
    )
  ) {
    return "all";
  }
  return null;
}

function inferDeleteReference(normalized: string): "latest" | "recent" | null {
  if (/\b(ultim[oa]|mais\s+recente)\b/.test(normalized)) {
    return "latest";
  }
  if (
    /\b(isso|isto|essa|esse|aquela|aquele|que\s+acabei\s+de|recem|anterior)\b/.test(
      normalized,
    ) ||
    /^\s*(?:desfaz|desfazer|desfaca)\b/.test(normalized)
  ) {
    return "recent";
  }
  return null;
}

function extractDeleteAmount(messageText: string): number | null {
  const normalized = normalizeText(messageText);
  if (/\b(acima de|maior que|abaixo de|menor que)\b/.test(normalized)) {
    return null;
  }
  const money = extractMoney(messageText);
  if (!money || money.value <= 0) return null;

  // Evita confundir datas ("14/11") com valor monetario.
  const withoutDates = normalized
    .replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, " ")
    .replace(/\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, " ");
  const cleanMoney = extractMoney(withoutDates);
  return cleanMoney && cleanMoney.value > 0 ? Math.abs(cleanMoney.value) : null;
}

function stripNonDescriptionParts(rawBody: string): string {
  const cardName = findCreditCardNameInText(rawBody);
  let text = normalizeText(rawBody);
  if (!text) return "";

  if (cardName) {
    text = text.replace(new RegExp(`\\b${normalizeText(cardName)}\\b`, "g"), " ");
  }

  text = text
    .replace(/\b\d{4}-\d{1,2}-\d{1,2}\b/g, " ")
    .replace(/\b\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?\b/g, " ")
    .replace(
      new RegExp(
        `(?:\\b(?:no\\s+valor\\s+de|valor\\s+de|de|por)\\s+)?(?:r\\$|rs)\\s*${MONEY_VALUE_PATTERN}`,
        "g",
      ),
      " ",
    )
    .replace(
      new RegExp(
        `(?:\\b(?:no\\s+valor\\s+de|valor\\s+de|de|por)\\s+)?${MONEY_VALUE_PATTERN}\\s*(?:reais|real|conto|contos|pila|pilas)\\b`,
        "g",
      ),
      " ",
    )
    .replace(
      /\b(?:cartao(?:\s+de\s+credito)?|credito|debito|pix|dinheiro|especie|fatura)\b/g,
      " ",
    )
    .replace(
      /\b(?:hoje|ontem|anteontem|esta\s+semana|essa\s+semana|semana\s+passada|este\s+mes|esse\s+mes|mes\s+passado)\b/g,
      " ",
    )
    .replace(/\s+/g, " ")
    .trim();

  // Remove artigo/tipo/referencia apenas das bordas para preservar "mae me mandou um", "uber", etc.
  const leadingNoise =
    /^(?:(?:o|a|os|as|um|uma|de|do|da|dos|das|no|na|nos|nas|em|com|por)\s+)*(?:(?:ultim[oa]|mais\s+recente|mesm[oa]|anterior)\s+)*(?:(?:transacao|despesa|gasto|compra|receita|entrada|ganho|lancamento|item|movimentacao)\b\s*)?(?:(?:de|do|da|com|chamada|chamado|descricao)\s+)?/i;
  const trailingNoise = /\s+(?:de|do|da|dos|das|no|na|em|com|por)$/i;

  let previous = "";
  while (previous !== text) {
    previous = text;
    text = text.replace(leadingNoise, "").replace(trailingNoise, "").trim();
  }

  return text;
}

export function extractDeleteDescription(messageText: string): string | null {
  const prefix = DELETE_PREFIX.exec(messageText);
  const body = prefix ? messageText.slice(prefix[0].length) : messageText;
  const candidate = stripNonDescriptionParts(body);
  if (!candidate || candidate.length < 2) return null;
  if (GENERIC_DELETE_PLACEHOLDERS.has(candidate)) return null;
  if (/^\d+(?:[.,]\d+)?$/.test(candidate)) return null;
  return candidate;
}

export function isGenericDeletePlaceholder(value?: string | null): boolean {
  if (!value) return true;
  const normalized = normalizeText(value);
  return !normalized || GENERIC_DELETE_PLACEHOLDERS.has(normalized);
}

export function normalizeCommandDelete(
  messageText: string,
  command: BFinanceCommand,
): BFinanceCommand {
  if (command.action !== "delete") return command;

  const normalized = normalizeText(messageText);
  const reference =
    command.update?.reference ?? inferDeleteReference(normalized);
  const inferredType = inferDeleteTransactionType(normalized);
  const extractedAmount = extractDeleteAmount(messageText);
  const extractedDescription = extractDeleteDescription(messageText);

  const existingDescription =
    command.filters?.description ?? command.data?.description ?? null;
  const sanitizedExistingDescription = isGenericDeletePlaceholder(
    existingDescription,
  )
    ? null
    : existingDescription;

  // Quando o usuario pede "excluir a ultima transacao" sem citar descricao real,
  // evita que lixo como "ultima transacao" vire filtro de descricao.
  const finalDescription =
    reference === "recent"
      ? null
      : (sanitizedExistingDescription ?? extractedDescription);

  const finalAmount =
    command.filters?.amount ?? command.data?.amount ?? extractedAmount;

  return {
    ...command,
    resource:
      command.resource === "card_transaction"
        ? "card_transaction"
        : "transaction",
    transactionType: inferredType ?? command.transactionType ?? "all",
    filters: {
      ...command.filters,
      description: finalDescription,
      amount: finalAmount ?? null,
      ...(reference === "latest"
        ? { limit: 1, orderBy: "created_desc" as const }
        : {}),
    },
    ...(reference
      ? {
          update: {
            ...command.update,
            reference,
          },
        }
      : {}),
  };
}
