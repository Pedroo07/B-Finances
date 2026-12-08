import {
  collection,
  doc,
  addDoc,
  deleteDoc,
  deleteField,
  getDoc,
  getDocs,
  query,
  where,
  writeBatch,
} from "firebase/firestore";
import { db } from "../firebase";
import { CardTransaction } from "../entities/cardTransaction";
import { UserCreditCard } from "../entities/userCreditCard";
import { getAuth } from "firebase/auth";
import { buildInstallmentSchedule } from "../creditCards/installments";
import { getCreditCardBankKey } from "../creditCards/catalog";
import {
  getCardPaidPeriodKeys,
  getTransactionInvoicePeriodKey,
} from "../creditCards/billing";
import { reconcilePaidInvoiceTransactionsForCards } from "../creditCards/reconcile";
import { getCachedData, invalidateCachedData, setCachedData } from "./clientCache";

export type CardTransactionDto = {
  description: string;
  category: string;
  date: string;
  amount: number;
  card: string;
  installmentGroupId?: string;
  installmentNumber?: number;
  installmentCount?: number;
};

export type CardInstallmentTransactionDto = {
  description: string;
  category: string;
  purchaseDate: string;
  totalAmount: number;
  card: string;
  installmentCount: number;
};

const auth = getAuth();

function getUserCardCollection() {
  const user = auth.currentUser;
  if (!user) throw new Error("User not authenticated");
  return collection(db, `users/${user.uid}/cardTransactions`);
}

export async function createCardTransaction(
  data: CardTransactionDto,
): Promise<CardTransaction> {
  const user = auth.currentUser;
  const cardsRef = getUserCardCollection();
  const createdCard = await addDoc(cardsRef, data);
  const created: CardTransaction = {
    id: createdCard.id,
    ...data,
  };
  const cached = getCachedData<CardTransaction[]>("cardTransactions", user?.uid);
  if (cached) {
    setCachedData("cardTransactions", [created, ...cached], user?.uid);
  } else {
    invalidateCachedData("cardTransactions", user?.uid);
  }
  return created;
}

export async function createCardInstallmentTransactions(
  data: CardInstallmentTransactionDto,
): Promise<CardTransaction[]> {
  const user = auth.currentUser;
  const schedule = buildInstallmentSchedule(data);
  const cardsRef = getUserCardCollection();
  const batch = writeBatch(db);
  const firstRef = doc(cardsRef);
  const transactionRefs = schedule.map((_, index) =>
    index === 0 ? firstRef : doc(cardsRef),
  );
  const installmentGroupId = firstRef.id;

  const transactions = schedule.map((installment, index) => {
    const transaction: Omit<CardTransaction, "id"> = {
      description: data.description,
      category: data.category,
      date: installment.date,
      amount: -installment.amount,
      card: data.card,
      installmentGroupId,
      installmentNumber: installment.installmentNumber,
      installmentCount: installment.installmentCount,
    };

    batch.set(transactionRefs[index], transaction);

    return {
      id: transactionRefs[index].id,
      ...transaction,
    };
  });

  await batch.commit();
  const cached = getCachedData<CardTransaction[]>("cardTransactions", user?.uid);
  if (cached) {
    setCachedData("cardTransactions", [...transactions, ...cached], user?.uid);
  } else {
    invalidateCachedData("cardTransactions", user?.uid);
  }
  return transactions;
}

export async function deleteCardTransaction(id: string): Promise<void> {
  const user = auth.currentUser;
  if (!user) throw new Error("User not authenticated");
  const docRef = doc(db, `users/${user.uid}/cardTransactions`, id);
  await deleteDoc(docRef);
  const cached = getCachedData<CardTransaction[]>("cardTransactions", user.uid);
  if (cached) {
    setCachedData(
      "cardTransactions",
      cached.filter((item) => item.id !== id),
      user.uid,
    );
  } else {
    invalidateCachedData("cardTransactions", user.uid);
  }
}

export async function deleteCardTransactions(ids: string[]): Promise<void> {
  const user = auth.currentUser;
  if (!user) throw new Error("User not authenticated");

  const uniqueIds = [...new Set(ids)];
  const batch = writeBatch(db);
  uniqueIds.forEach((id) => {
    batch.delete(doc(db, `users/${user.uid}/cardTransactions`, id));
  });
  await batch.commit();
  const removedSet = new Set(uniqueIds);
  const cached = getCachedData<CardTransaction[]>("cardTransactions", user.uid);
  if (cached) {
    setCachedData(
      "cardTransactions",
      cached.filter((item) => !removedSet.has(item.id)),
      user.uid,
    );
  } else {
    invalidateCachedData("cardTransactions", user.uid);
  }
}

export async function getCardTransaction(): Promise<CardTransaction[]> {
  const user = auth.currentUser;
  const cardsRef = getUserCardCollection();
  const foundCard = await getDocs(cardsRef);

  const items = foundCard.docs.map((doc) => ({
    id: doc.id,
    ...doc.data(),
  })) as CardTransaction[];

  setCachedData("cardTransactions", items, user?.uid);
  return items;
}

const FIRESTORE_BATCH_LIMIT = 400;

export async function markCardTransactionsAsPaid(params: {
  bankKey: string;
  periodKey: string;
  paymentTransactionId: string;
  paidAt: string;
  closingDay: number;
  dueDay: number;
  periodLabel?: string;
  paidPeriodKeys?: Set<string> | Iterable<string>;
}): Promise<string[]> {
  const user = auth.currentUser;
  if (!user) throw new Error("User not authenticated");

  const cardsRef = getUserCardCollection();
  const snapshot = await getDocs(cardsRef);
  const bankDocs = snapshot.docs.filter(
    (docSnap) =>
      getCreditCardBankKey((docSnap.data() as CardTransaction).card) ===
      params.bankKey,
  );

  let cardInvoices: UserCreditCard["invoices"] | undefined;
  if (!params.paidPeriodKeys) {
    try {
      const cardSnap = await getDoc(
        doc(db, `users/${user.uid}/creditCards`, params.bankKey),
      );
      cardInvoices = cardSnap.exists()
        ? (cardSnap.data() as UserCreditCard).invoices
        : undefined;
    } catch {
      cardInvoices = undefined;
    }
  }

  const priorPaidPeriodKeys = new Set<string>(
    params.paidPeriodKeys
      ? params.paidPeriodKeys
      : getCardPaidPeriodKeys(cardInvoices),
  );
  for (const key of getCardPaidPeriodKeys(
    null,
    bankDocs.map((docSnap) => docSnap.data() as CardTransaction),
  )) {
    priorPaidPeriodKeys.add(key);
  }
  priorPaidPeriodKeys.delete(params.periodKey);

  const docsToUpdate: typeof bankDocs = [];

  for (const docSnap of bankDocs) {
    const data = docSnap.data() as CardTransaction;
    if (
      data.invoicePaid &&
      data.invoicePeriodKey &&
      data.invoicePeriodKey !== params.periodKey
    ) {
      continue;
    }

    const txPeriod = getTransactionInvoicePeriodKey(
      data,
      params.closingDay,
      params.dueDay,
      priorPaidPeriodKeys,
    );
    if (txPeriod !== params.periodKey) continue;

    docsToUpdate.push(docSnap);
  }

  const updatedIds: string[] = [];

  for (let i = 0; i < docsToUpdate.length; i += FIRESTORE_BATCH_LIMIT) {
    const chunk = docsToUpdate.slice(i, i + FIRESTORE_BATCH_LIMIT);
    const batch = writeBatch(db);
    for (const docSnap of chunk) {
      batch.update(docSnap.ref, {
        invoicePaid: true,
        invoicePeriodKey: params.periodKey,
        invoicePaidAt: params.paidAt,
        invoicePaymentTransactionId: params.paymentTransactionId,
        ...(params.periodLabel && { invoicePeriodLabel: params.periodLabel }),
      });
      updatedIds.push(docSnap.id);
    }
    await batch.commit();
  }

  if (updatedIds.length > 0) {
    invalidateCachedData("cardTransactions", user.uid);
  }

  return updatedIds;
}

export async function unmarkCardTransactionsAsPaid(
  paymentTransactionId: string,
): Promise<string[]> {
  const user = auth.currentUser;
  if (!user) throw new Error("User not authenticated");

  const cardsRef = getUserCardCollection();
  const snapshot = await getDocs(
    query(
      cardsRef,
      where("invoicePaymentTransactionId", "==", paymentTransactionId),
    ),
  );

  if (snapshot.empty) return [];

  const updatedIds: string[] = [];

  for (let i = 0; i < snapshot.docs.length; i += FIRESTORE_BATCH_LIMIT) {
    const chunk = snapshot.docs.slice(i, i + FIRESTORE_BATCH_LIMIT);
    const batch = writeBatch(db);
    for (const docSnap of chunk) {
      batch.update(docSnap.ref, {
        invoicePaid: deleteField(),
        invoicePeriodKey: deleteField(),
        invoicePaymentTransactionId: deleteField(),
        invoicePaidAt: deleteField(),
        invoicePeriodLabel: deleteField(),
      });
      updatedIds.push(docSnap.id);
    }
    await batch.commit();
  }

  invalidateCachedData("cardTransactions", user.uid);
  return updatedIds;
}

export async function reconcilePaidCardTransactions(
  cards: UserCreditCard[],
  transactions: CardTransaction[],
): Promise<CardTransaction[]> {
  if (cards.length === 0 || transactions.length === 0) {
    return transactions;
  }

  const { updates, transactions: reconciled } =
    reconcilePaidInvoiceTransactionsForCards(cards, transactions);

  if (updates.length === 0) {
    return transactions;
  }

  const user = auth.currentUser;
  if (user) {
    try {
      for (let i = 0; i < updates.length; i += FIRESTORE_BATCH_LIMIT) {
        const chunk = updates.slice(i, i + FIRESTORE_BATCH_LIMIT);
        const batch = writeBatch(db);
        for (const update of chunk) {
          const docRef = doc(db, `users/${user.uid}/cardTransactions`, update.id);
          batch.update(docRef, {
            invoicePaid: true,
            invoicePeriodKey: update.invoicePeriodKey,
            ...(update.invoicePaidAt && { invoicePaidAt: update.invoicePaidAt }),
            ...(update.invoicePaymentTransactionId && {
              invoicePaymentTransactionId: update.invoicePaymentTransactionId,
            }),
            ...(update.invoicePeriodLabel && {
              invoicePeriodLabel: update.invoicePeriodLabel,
            }),
          });
        }
        await batch.commit();
      }
      setCachedData("cardTransactions", reconciled, user.uid);
    } catch (error) {
      console.error("Error persisting reconciled card transactions:", error);
    }
  }

  return reconciled;
}
