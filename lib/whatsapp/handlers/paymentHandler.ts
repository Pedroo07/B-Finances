import { IntentType } from "../intents/intentTypes";
import {
  findBillByDescription,
  payBillAccount,
} from "@/lib/services/admin/billAccountsAdmin";
import {
  InvoicePaymentRejectedError,
  payCardInvoice,
} from "@/lib/services/admin/userCreditCardsAdmin";
import { formatBrasiliaDate } from "@/lib/whatsapp/utils/brasiliaDate";

type PaymentParameters = Record<string, unknown>;

function getStringParameter(
  parameters: PaymentParameters,
  key: string,
): string | undefined {
  const value = parameters[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function getNumberParameter(
  parameters: PaymentParameters,
  key: string,
): number | undefined {
  const value = parameters[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value.replace(",", "."));
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  return undefined;
}

export type PendingBillSelectionAction = {
  type: "select_bill_for_payment";
  bills: Array<{ id: string; description: string; amount: number }>;
};

export async function handlePayment(
  userId: string,
  intent: IntentType,
  parameters: PaymentParameters,
): Promise<string> {
  const detailed = await handlePaymentDetailed(userId, intent, parameters);
  return detailed.message;
}

export async function handlePaymentDetailed(
  userId: string,
  intent: IntentType,
  parameters: PaymentParameters,
): Promise<{
  message: string;
  pendingAction?: PendingBillSelectionAction;
}> {
  try {
    if (intent === IntentType.PAY_BILL) {
      return await handleBillPayment(userId, parameters);
    }

    if (intent === IntentType.PAY_CARD_INVOICE) {
      return { message: await handleCardInvoicePayment(userId, parameters) };
    }

    return { message: "❌ Tipo de pagamento não reconhecido." };
  } catch (error) {
    console.error("Erro ao processar pagamento:", error);
    return {
      message: "❌ Ocorreu um erro ao processar o pagamento. Tente novamente.",
    };
  }
}

export async function confirmBillSelection(
  userId: string,
  pendingAction: PendingBillSelectionAction,
  selectionText: string,
): Promise<{ message: string; keepPending?: boolean }> {
  const normalized = selectionText
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
  const numMatch = normalized.replace(/^#/, "").match(/^\d+$/);
  const selectedBill = numMatch
    ? pendingAction.bills[Number(numMatch[0]) - 1]
    : pendingAction.bills.find((bill) => {
        const desc = bill.description
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .trim();
        return desc === normalized || desc.includes(normalized);
      });

  if (!selectedBill) {
    return {
      keepPending: true,
      message: `Não encontrei essa opção. Responda com o número da conta (1 a ${pendingAction.bills.length}) ou envie "cancelar".`,
    };
  }

  const today = formatBrasiliaDate();
  await payBillAccount(userId, selectedBill.id, today);
  return {
    message: `✅ Conta "${selectedBill.description}" paga com sucesso!\n💰 Valor: R$ ${selectedBill.amount.toFixed(2)}`,
  };
}

async function handleBillPayment(
  userId: string,
  parameters: PaymentParameters,
): Promise<{
  message: string;
  pendingAction?: PendingBillSelectionAction;
}> {
  const description = getStringParameter(parameters, "description");

  if (!description) {
    return {
      message:
        "❌ Por favor, especifique qual conta você quer pagar (ex: 'pagar conta de luz').",
    };
  }

  const bills = await findBillByDescription(userId, description);

  if (bills.length === 0) {
    return {
      message: "❌ Nenhuma conta pendente encontrada com essa descrição.",
    };
  }

  if (bills.length > 1) {
    let response = `🔍 Encontrei ${bills.length} contas:\n\n`;
    bills.forEach((bill, index) => {
      response += `${index + 1}. ${bill.description} - R$ ${bill.amount.toFixed(2)}\n`;
    });
    response += `\n_Qual você deseja pagar? Responda com o número ou "cancelar"._`;
    return {
      message: response,
      pendingAction: {
        type: "select_bill_for_payment",
        bills: bills.map((bill) => ({
          id: bill.id,
          description: bill.description,
          amount: bill.amount,
        })),
      },
    };
  }

  const bill = bills[0];
  const today = formatBrasiliaDate();

  await payBillAccount(userId, bill.id, today);

  return {
    message: `✅ Conta "${bill.description}" paga com sucesso!\n💰 Valor: R$ ${bill.amount.toFixed(2)}`,
  };
}

async function handleCardInvoicePayment(
  userId: string,
  parameters: PaymentParameters,
): Promise<string> {
  const cardName = getStringParameter(parameters, "card");
  const amount = getNumberParameter(parameters, "amount");

  if (!cardName) {
    return "❌ Por favor, especifique qual cartão você pagou (ex: 'paguei fatura do Nubank').";
  }

  if (!amount || amount <= 0) {
    return "❌ Por favor, especifique o valor pago (ex: 'paguei 500 reais da fatura do Nubank').";
  }

  const today = formatBrasiliaDate();

  try {
    const result = await payCardInvoice(userId, cardName, amount, today, {
      month: getNumberParameter(parameters, "month"),
      year: getNumberParameter(parameters, "year"),
    });

    let response = `✅ Pagamento da fatura do ${cardName} registrado!\n💰 Valor: R$ ${result.paid.toFixed(2)}`;
    if (result.rolledOver > 0) {
      response += `\n↪️ Pagamento parcial: R$ ${result.rolledOver.toFixed(2)} foram para a próxima fatura.`;
    }
    return response;
  } catch (error) {
    if (error instanceof InvoicePaymentRejectedError) {
      return error.reason === "already_paid"
        ? `ℹ️ A fatura do ${cardName} já está paga, não há saldo a pagar.`
        : `❌ O valor informado é maior que o saldo da fatura do ${cardName} (R$ ${error.remaining.toFixed(2)}). Informe um valor até esse saldo.`;
    }
    throw error;
  }
}
