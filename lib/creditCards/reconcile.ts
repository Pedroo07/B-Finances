import type { CardTransaction } from "../entities/cardTransaction.ts";
import type { UserCreditCard } from "../entities/userCreditCard.ts";
import {
  getInvoicePeriodKeyForDate,
  getNextPeriodKey,
  isValidBillingDay,
} from "./billing.ts";
import { getCreditCardBankKey } from "./catalog.ts";
import {
  computeInvoiceBalance,
  getInvoiceCarryIn,
  getInvoicePayments,
} from "./invoiceBalance.ts";

export type ReconcilePaidTransactionUpdate = {
  id: string;
  bankKey: string;
  invoicePaid: true;
  invoicePeriodKey: string;
  invoicePaidAt: string;
  invoicePaymentTransactionId: string;
  invoicePeriodLabel: string;
};

type ReconcilableCard = Pick<
  UserCreditCard,
  "id" | "bankKey" | "closingDay" | "dueDay" | "invoices"
>;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SUBSET_SEARCH_ITEMS = 24;

function toCents(value: number): number {
  return Math.round(Math.abs(value) * 100);
}

function sumCents(items: CardTransaction[]): number {
  return items.reduce((sum, item) => sum + toCents(item.amount), 0);
}

function compareTransactionsChronologically(
  a: CardTransaction,
  b: CardTransaction,
): number {
  return a.date.localeCompare(b.date) || a.id.localeCompare(b.id);
}

function findMatchingSubset(
  candidates: CardTransaction[],
  targetCents: number,
  toleranceCents: number,
): CardTransaction[] | null {
  if (candidates.length === 0 || targetCents <= 0) return null;

  const totalCents = sumCents(candidates);
  if (Math.abs(totalCents - targetCents) <= toleranceCents) {
    return candidates;
  }
  if (totalCents < targetCents - toleranceCents) {
    return null;
  }

  // Chronological prefix match
  let prefixCents = 0;
  for (let index = 0; index < candidates.length; index++) {
    prefixCents += toCents(candidates[index].amount);
    if (Math.abs(prefixCents - targetCents) <= toleranceCents) {
      return candidates.slice(0, index + 1);
    }
    if (prefixCents > targetCents + toleranceCents) {
      break;
    }
  }

  if (candidates.length > MAX_SUBSET_SEARCH_ITEMS) {
    return null;
  }

  const amounts = candidates.map((item) => toCents(item.amount));
  const suffixRemaining = new Array<number>(candidates.length + 1).fill(0);
  for (let i = candidates.length - 1; i >= 0; i--) {
    suffixRemaining[i] = suffixRemaining[i + 1] + amounts[i];
  }

  let bestDiff = Number.POSITIVE_INFINITY;
  let bestIndices: number[] | null = null;
  const currentIndices: number[] = [];

  const search = (index: number, currentSum: number) => {
    if (bestDiff === 0) return;

    const diff = Math.abs(currentSum - targetCents);
    if (currentIndices.length > 0 && diff <= toleranceCents && diff < bestDiff) {
      bestDiff = diff;
      bestIndices = [...currentIndices];
      if (bestDiff === 0) return;
    }

    if (index >= candidates.length) return;
    if (currentSum > targetCents + toleranceCents) return;
    if (currentSum + suffixRemaining[index] < targetCents - toleranceCents) {
      return;
    }

    currentIndices.push(index);
    search(index + 1, currentSum + amounts[index]);
    currentIndices.pop();

    search(index + 1, currentSum);
  };

  search(0, 0);

  if (!bestIndices) return null;
  const chosen = bestIndices as number[];
  return chosen.map((idx) => candidates[idx]);
}

function transactionMatchesCard(
  transaction: CardTransaction,
  bankKey: string,
  cardBankKey: string,
): boolean {
  const txBankKey = getCreditCardBankKey(transaction.card);
  return txBankKey ? txBankKey === bankKey : transaction.card === cardBankKey;
}

function getSafeRawPeriodKey(
  date: string,
  closingDay: number,
  dueDay: number,
): string | null {
  try {
    return getInvoicePeriodKeyForDate(date, closingDay, dueDay);
  } catch {
    return null;
  }
}

export function reconcilePaidInvoiceTransactionsForCard(
  card: ReconcilableCard,
  transactions: CardTransaction[],
): {
  updates: ReconcilePaidTransactionUpdate[];
  transactions: CardTransaction[];
} {
  if (
    !isValidBillingDay(card.closingDay) ||
    !isValidBillingDay(card.dueDay) ||
    !card.invoices
  ) {
    return { updates: [], transactions };
  }

  const closingDay = card.closingDay;
  const dueDay = card.dueDay;
  const bankKey = getCreditCardBankKey(card.bankKey ?? card.id) ?? card.bankKey;

  const paidPeriods = Object.keys(card.invoices)
    .filter((periodKey) => getInvoicePayments(card.invoices?.[periodKey]).length > 0)
    .sort();

  if (paidPeriods.length === 0) {
    return { updates: [], transactions };
  }

  const workingTransactions = transactions.map((tx) => ({ ...tx }));
  const cardTransactions = workingTransactions.filter((tx) =>
    transactionMatchesCard(tx, bankKey, card.bankKey),
  );

  if (cardTransactions.length === 0) {
    return { updates: [], transactions };
  }

  const updatesById = new Map<string, ReconcilePaidTransactionUpdate>();

  for (const periodKey of paidPeriods) {
    const payments = getInvoicePayments(card.invoices[periodKey]);
    const lastPayment = payments.at(-1);
    const settledCents = payments.reduce(
      (sum, entry) => sum + toCents(entry.amount) + toCents(entry.rolledOver ?? 0),
      0,
    );
    const carryInCents = toCents(getInvoiceCarryIn(card.invoices, periodKey));
    const expectedPurchasesCents = Math.max(settledCents - carryInCents, 0);

    if (expectedPurchasesCents <= 0) continue;

    const paymentTxIds = new Set(
      payments.map((entry) => entry.transactionId).filter(Boolean),
    );
    const validPaidDates = payments
      .map((entry) => entry.paidAt)
      .filter((date) => DATE_PATTERN.test(date))
      .sort();
    const lastPaidAt = validPaidDates.at(-1) ?? "";
    const resolvedPaymentTxId = lastPayment?.transactionId ?? "";
    const periodLabel = `Fatura ${periodKey}`;

    let alreadyMarkedCents = 0;

    for (const tx of cardTransactions) {
      if (tx.invoicePaid && tx.invoicePeriodKey === periodKey) {
        alreadyMarkedCents += toCents(tx.amount);
        continue;
      }

      const matchesPaymentTx = Boolean(
        tx.invoicePaymentTransactionId &&
          paymentTxIds.has(tx.invoicePaymentTransactionId),
      );
      const isLegacyPaidForPeriod =
        Boolean(tx.invoicePaid) &&
        !tx.invoicePeriodKey &&
        (matchesPaymentTx ||
          getSafeRawPeriodKey(tx.date, closingDay, dueDay) === periodKey);

      if (isLegacyPaidForPeriod || (!tx.invoicePaid && matchesPaymentTx)) {
        tx.invoicePaid = true;
        tx.invoicePeriodKey = periodKey;
        tx.invoicePaidAt = tx.invoicePaidAt || lastPaidAt;
        tx.invoicePaymentTransactionId =
          tx.invoicePaymentTransactionId || resolvedPaymentTxId;
        tx.invoicePeriodLabel = tx.invoicePeriodLabel || periodLabel;
        updatesById.set(tx.id, {
          id: tx.id,
          bankKey,
          invoicePaid: true,
          invoicePeriodKey: periodKey,
          invoicePaidAt: tx.invoicePaidAt,
          invoicePaymentTransactionId: tx.invoicePaymentTransactionId,
          invoicePeriodLabel: tx.invoicePeriodLabel,
        });
        alreadyMarkedCents += toCents(tx.amount);
      }
    }

    const missingCents = expectedPurchasesCents - alreadyMarkedCents;
    if (missingCents <= 1) continue;

    const unmarked = cardTransactions
      .filter((tx) => !tx.invoicePaid && !tx.invoicePeriodKey)
      .sort(compareTransactionsChronologically);

    if (unmarked.length === 0) continue;

    const priorOrCurrent = unmarked.filter((tx) => {
      const rawPeriod = getSafeRawPeriodKey(tx.date, closingDay, dueDay);
      return rawPeriod !== null && rawPeriod <= periodKey;
    });
    // Billing dates may have changed since these purchases were made. In that
    // case, the current billing rules can assign an old purchase to a period
    // after the invoice that was already paid. Search all unmarked purchases
    // made by the payment date, regardless of their newly calculated period.
    const candidatesBeforePaidAt = lastPaidAt
      ? unmarked.filter((tx) => tx.date <= lastPaidAt)
      : priorOrCurrent;

    let matched: CardTransaction[] = [];

    const beforePaidAtSum = sumCents(candidatesBeforePaidAt);
    const priorOrCurrentSum = sumCents(priorOrCurrent);

    if (
      candidatesBeforePaidAt.length > 0 &&
      Math.abs(beforePaidAtSum - missingCents) <= 5
    ) {
      matched = candidatesBeforePaidAt;
    } else if (
      priorOrCurrent.length > 0 &&
      Math.abs(priorOrCurrentSum - missingCents) <= 5
    ) {
      matched = priorOrCurrent;
    } else {
      matched =
        findMatchingSubset(candidatesBeforePaidAt, missingCents, 5) ??
        (priorOrCurrent.length !== candidatesBeforePaidAt.length
          ? findMatchingSubset(priorOrCurrent, missingCents, 5)
          : null) ??
        [];
    }

    const remainingMissingCents = missingCents - sumCents(matched);
    if (remainingMissingCents > 5 && lastPaidAt) {
      const matchedIds = new Set(matched.map((tx) => tx.id));
      const nextPeriodKey = getNextPeriodKey(periodKey);
      const nextPeriodCandidates = unmarked.filter((tx) => {
        if (matchedIds.has(tx.id)) return false;
        const rawPeriod = getSafeRawPeriodKey(tx.date, closingDay, dueDay);
        return rawPeriod === nextPeriodKey && tx.date <= lastPaidAt;
      });
      const extraMatched = findMatchingSubset(
        nextPeriodCandidates,
        remainingMissingCents,
        2,
      );
      if (extraMatched) {
        matched = [...matched, ...extraMatched];
      }
    }

    for (const tx of matched) {
      tx.invoicePaid = true;
      tx.invoicePeriodKey = periodKey;
      tx.invoicePaidAt = lastPaidAt;
      tx.invoicePaymentTransactionId = resolvedPaymentTxId;
      tx.invoicePeriodLabel = periodLabel;
      updatesById.set(tx.id, {
        id: tx.id,
        bankKey,
        invoicePaid: true,
        invoicePeriodKey: periodKey,
        invoicePaidAt: lastPaidAt,
        invoicePaymentTransactionId: resolvedPaymentTxId,
        invoicePeriodLabel: periodLabel,
      });
    }
  }

  const updates = [...updatesById.values()];
  return {
    updates,
    transactions: updates.length > 0 ? workingTransactions : transactions,
  };
}

export function reconcilePaidInvoiceTransactionsForCards(
  cards: ReconcilableCard[],
  transactions: CardTransaction[],
): {
  updates: ReconcilePaidTransactionUpdate[];
  transactions: CardTransaction[];
} {
  let currentTransactions = transactions;
  const allUpdates: ReconcilePaidTransactionUpdate[] = [];

  for (const card of cards) {
    const result = reconcilePaidInvoiceTransactionsForCard(
      card,
      currentTransactions,
    );
    if (result.updates.length > 0) {
      allUpdates.push(...result.updates);
      currentTransactions = result.transactions;
    }
  }

  return {
    updates: allUpdates,
    transactions: currentTransactions,
  };
}

export function getSettledPaidPeriodKeys(
  card: ReconcilableCard,
  cardTransactions: CardTransaction[],
): Set<string> {
  const paid = new Set<string>();

  for (const tx of cardTransactions) {
    if (tx.invoicePaid && tx.invoicePeriodKey) {
      paid.add(tx.invoicePeriodKey);
    }
  }

  if (
    !card.invoices ||
    !isValidBillingDay(card.closingDay) ||
    !isValidBillingDay(card.dueDay)
  ) {
    return paid;
  }

  const closingDay = card.closingDay;
  const dueDay = card.dueDay;
  const totalsByPeriod: Record<string, number> = {};

  for (const tx of cardTransactions) {
    const key =
      tx.invoicePeriodKey ??
      getSafeRawPeriodKey(tx.date, closingDay, dueDay);
    if (!key) continue;
    totalsByPeriod[key] = (totalsByPeriod[key] || 0) + Math.abs(tx.amount);
  }

  for (const periodKey of Object.keys(card.invoices)) {
    const payments = getInvoicePayments(card.invoices[periodKey]);
    if (payments.length === 0) continue;

    const balance = computeInvoiceBalance({
      purchases: totalsByPeriod[periodKey] || 0,
      invoices: card.invoices,
      periodKey,
    });
    if (balance.isPaid) {
      paid.add(periodKey);
    }
  }

  return paid;
}
