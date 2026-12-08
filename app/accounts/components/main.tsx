"use client";
import { FC, useEffect, useState } from "react";
import { useAuthState } from "react-firebase-hooks/auth";
import { auth } from "@/lib/firebase";
import {
  BillAccountDto,
  createBillAccount,
  createMonthlyBillAccountSeries,
  deleteBillAccount,
  deleteMonthlyBillAccountOccurrence,
  deleteMonthlyBillAccountSeries,
  getBillAccounts,
  getLegacyBillPaymentCandidates,
  hideBillAccountFromList,
  payBillAccount,
  syncCreditCardInvoiceBills,
  syncMonthlyBillAccountOccurrences,
  unpayBillAccount,
  updateBillAccount,
} from "@/lib/services/billAccounts";
import { BillAccount } from "@/lib/entities/billAccount";
import { getTransaction } from "@/lib/services/transactions";
import { getUserCreditCards } from "@/lib/services/userCreditCards";
import {
  getCardTransaction,
  reconcilePaidCardTransactions,
} from "@/lib/services/cardTransactions";
import { reconcilePaidInvoiceTransactionsForCards } from "@/lib/creditCards/reconcile";
import { CardTransaction } from "@/lib/entities/cardTransaction";
import { BANKS, BankKey } from "@/app/CreditCard/banks";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogContent,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SelectLabel,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { FiPlusCircle } from "react-icons/fi";
import { Skeleton } from "@/components/ui/skeleton";
import { formatCurrency } from "@/lib/utils";
import { UserCreditCard } from "@/lib/entities/userCreditCard";
import { Transaction } from "@/lib/entities/transaction";
import {
  getCardPaidPeriodKeys,
  getInvoiceDueDate,
  getInvoicePeriodKeyForDate,
  getTransactionInvoicePeriodKey,
  isValidBillingDay,
} from "@/lib/creditCards/billing";
import {
  getCreditCardBankKey,
  getCreditCardName,
} from "@/lib/creditCards/catalog";
import {
  computeInvoiceBalance,
  getInvoicePayments,
  getInvoicePeriodsWithBalance,
} from "@/lib/creditCards/invoiceBalance";
import { getCachedData } from "@/lib/services/clientCache";

const getTodayDate = () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

const formatDisplayDate = (date: string) => {
  if (!date) return "";
  const [year, month, day] = date.split("-");
  if (!year || !month || !day) return date;
  return `${day}/${month}/${year}`;
};

const getBillStatus = (
  bill: BillAccount,
): "paid" | "overdue" | "due-soon" | "pending" => {
  if (bill.status === "paid") return "paid";

  const today = getTodayDate();
  const dueDate = bill.dueDate;

  if (dueDate < today) return "overdue";

  const todayDate = new Date(`${today}T00:00:00`);
  const dueDateObj = new Date(`${dueDate}T00:00:00`);
  const diffTime = dueDateObj.getTime() - todayDate.getTime();
  const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

  if (diffDays <= 5 && diffDays >= 0) return "due-soon";

  return "pending";
};

const getStatusColor = (status: string) => {
  const colors: Record<string, string> = {
    paid: "border-[#22C55E]/20 bg-[#22C55E]/10 text-[#15803D] dark:bg-[#22C55E]/18 dark:text-[#4ADE80]",
    overdue:
      "border-rose-500/20 bg-rose-500/10 text-rose-700 dark:bg-rose-500/18 dark:text-rose-300",
    "due-soon":
      "border-amber-500/20 bg-amber-500/10 text-amber-700 dark:bg-amber-500/18 dark:text-amber-300",
    pending:
      "border-border/60 bg-[#F8FAFC] text-[#334155] dark:bg-white/5 dark:text-[#CBD5E1]",
  };
  return colors[status] || colors.pending;
};

const getStatusLabel = (status: string) => {
  const labels: Record<string, string> = {
    paid: "Pago",
    overdue: "Atrasado",
    "due-soon": "Vence em breve",
    pending: "Pendente",
  };
  return labels[status] || "Pendente";
};

const getTodayDate_YYYYMMDD = () => {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
};

type CreditCardInvoiceSummary = {
  card: UserCreditCard;
  invoiceAmount: number;
  totalAmount: number;
  isPaid: boolean;
  periodKey: string;
  dueDate: string;
  paymentTransactionId?: string;
  paidAt?: string;
};

const isCreditCardInvoiceBill = (bill: BillAccount): boolean => {
  return (
    bill.source === "credit_card_invoice" ||
    Boolean(bill.creditCardId && bill.creditCardInvoicePeriodKey)
  );
};

const getCreditCardInvoiceSummaries = (
  cards: UserCreditCard[],
  transactions: CardTransaction[],
): CreditCardInvoiceSummary[] => {
  return cards.flatMap((card) => {
    if (
      !isValidBillingDay(card.closingDay) ||
      !isValidBillingDay(card.dueDay)
    ) {
      return [];
    }

    const closingDay = card.closingDay;
    const dueDay = card.dueDay;
    const cardItems = transactions.filter((transaction) => {
      return getCreditCardBankKey(transaction.card) === card.bankKey;
    });
    const cardPaidPeriodKeys = getCardPaidPeriodKeys(card.invoices, cardItems);

    const totalsByPeriod = cardItems.reduce<Record<string, number>>(
      (totals, item) => {
        const itemPeriodKey = getTransactionInvoicePeriodKey(
          item,
          closingDay,
          dueDay,
          cardPaidPeriodKeys,
        );
        totals[itemPeriodKey] =
          (totals[itemPeriodKey] || 0) + Math.abs(item.amount);
        return totals;
      },
      {},
    );

    return getInvoicePeriodsWithBalance(
      card.invoices,
      Object.keys(totalsByPeriod),
    ).map((periodKey) => {
      const itemsInPeriod = cardItems.filter(
        (item) =>
          getTransactionInvoicePeriodKey(
            item,
            closingDay,
            dueDay,
            cardPaidPeriodKeys,
          ) === periodKey,
      );
      const allItemsPaid =
        itemsInPeriod.length > 0 &&
        itemsInPeriod.every((item) => item.invoicePaid);
      const balance = computeInvoiceBalance({
        purchases: totalsByPeriod[periodKey] || 0,
        invoices: card.invoices,
        periodKey,
      });
      const lastPayment = balance.payments.at(-1);
      const isPaid =
        cardPaidPeriodKeys.has(periodKey) || balance.isPaid || allItemsPaid;

      return {
        card,
        invoiceAmount: isPaid ? 0 : balance.remaining,
        totalAmount: balance.total,
        isPaid,
        periodKey,
        dueDate: getInvoiceDueDate(periodKey, closingDay, dueDay),
        paymentTransactionId: lastPayment?.transactionId,
        paidAt: lastPayment?.paidAt,
      };
    });
  });
};

export const Main: FC = () => {
  const [bills, setBills] = useState<BillAccount[]>([]);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [userCards, setUserCards] = useState<UserCreditCard[]>([]);
  const [cardTransactions, setCardTransactions] = useState<CardTransaction[]>(
    [],
  );
  const [user, loading] = useAuthState(auth);
  const [isLoading, setIsLoading] = useState(true);

  const [description, setDescription] = useState("");
  const [amount, setAmount] = useState(0);
  const [dueDate, setDueDate] = useState("");
  const [recurrence, setRecurrence] = useState<
    "unique" | "monthly" | "installments"
  >("unique");
  const [installments, setInstallments] = useState(1);
  const [isDialogOpen, setIsDialogOpen] = useState(false);
  const [creditCardId, setCreditCardId] = useState("");
  const [isDescriptionFocused, setIsDescriptionFocused] = useState(false);
  const [paymentDate, setPaymentDate] = useState(getTodayDate_YYYYMMDD());
  const [isPaymentDialogOpen, setIsPaymentDialogOpen] = useState(false);
  const [selectedBillForPayment, setSelectedBillForPayment] =
    useState<BillAccount | null>(null);
  const [billPaymentAmount, setBillPaymentAmount] = useState(0);
  const [billPaymentInterest, setBillPaymentInterest] = useState(0);
  const [billPaymentError, setBillPaymentError] = useState("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [dateError, setDateError] = useState("");
  const [statusFilter, setStatusFilter] = useState<
    "all" | "paid" | "overdue" | "pending"
  >("all");
  const [periodFilter, setPeriodFilter] = useState<
    "current" | "next" | "all" | "custom"
  >("current");
  const [customMonth, setCustomMonth] = useState<string>("");
  const [showAddTransactionDialog, setShowAddTransactionDialog] =
    useState(false);
  const [creditCardInvoicePeriodKey, setCreditCardInvoicePeriodKey] =
    useState("");
  const [billToDelete, setBillToDelete] = useState<BillAccount | null>(null);
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);

  const sortBillsByDate = (bills: BillAccount[]): BillAccount[] => {
    return [...bills].sort(
      (a, b) => new Date(a.dueDate).getTime() - new Date(b.dueDate).getTime(),
    );
  };

  const formatLocalDate = (date: Date): string => {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  };

  const getCurrentMonthRange = () => {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth();
    const start = formatLocalDate(new Date(year, month, 1));
    const end = formatLocalDate(new Date(year, month + 1, 0));
    return { start, end };
  };

  const getNextMonthRange = () => {
    const now = new Date();
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    const start = formatLocalDate(new Date(year, month, 1));
    const end = formatLocalDate(new Date(year, month + 1, 0));
    return { start, end };
  };

  const filterBillsByPeriod = (
    bills: BillAccount[],
    period: "current" | "next" | "all" | "custom",
    customMonthStr: string,
  ) => {
    if (period === "all") return bills;

    let start = "",
      end = "";
    if (period === "current") {
      const range = getCurrentMonthRange();
      start = range.start;
      end = range.end;
    } else if (period === "next") {
      const range = getNextMonthRange();
      start = range.start;
      end = range.end;
    } else if (period === "custom" && customMonthStr) {
      const [year, month] = customMonthStr.split("-").map(Number);
      start = formatLocalDate(new Date(year, month - 1, 1));
      end = formatLocalDate(new Date(year, month, 0));
    } else {
      return bills;
    }

    return bills.filter((bill) => bill.dueDate >= start && bill.dueDate <= end);
  };

  const filterBillsByStatus = (bills: BillAccount[], status: string) => {
    if (status === "all") return bills;

    return bills
      .map((bill) => ({ bill, billStatus: getBillStatus(bill) }))
      .filter(({ billStatus }) => {
        if (status === "pending")
          return billStatus === "pending" || billStatus === "due-soon";
        return billStatus === status;
      })
      .map(({ bill }) => bill);
  };

  const getFilteredBills = () => {
    const visibleBills = bills.filter((bill) => !bill.hiddenFromBills);
    const byPeriod = filterBillsByPeriod(
      visibleBills,
      periodFilter,
      customMonth,
    );
    const byStatus = filterBillsByStatus(byPeriod, statusFilter);
    return sortBillsByDate(byStatus);
  };

  useEffect(() => {
    if (typeof window === "undefined") return;
    const cachedBills = getCachedData<BillAccount[]>("billAccounts", user?.uid);
    const cachedTx = getCachedData<Transaction[]>("transactions", user?.uid);
    const cachedCards = getCachedData<UserCreditCard[]>(
      "userCreditCards",
      user?.uid,
    );
    const cachedCardTx = getCachedData<CardTransaction[]>(
      "cardTransactions",
      user?.uid,
    );

    if (cachedBills) {
      setBills(sortBillsByDate(cachedBills));
      setIsLoading(false);
    }
    if (cachedTx) setTransactions(cachedTx);
    if (cachedCards) setUserCards(cachedCards);
    if (cachedCardTx) {
      setCardTransactions(
        cachedCards
          ? reconcilePaidInvoiceTransactionsForCards(cachedCards, cachedCardTx)
              .transactions
          : cachedCardTx,
      );
    }
  }, [user?.uid]);

  useEffect(() => {
    if (loading || !user || typeof window === "undefined") return;

    let isMounted = true;

    const fetchData = async () => {
      try {
        const [billsData, transactionsData, cardsData, cardTransactionsData] =
          await Promise.all([
            getBillAccounts(),
            getTransaction(),
            getUserCreditCards(),
            getCardTransaction(),
          ]);
        const reconciledCardTransactions = await reconcilePaidCardTransactions(
          cardsData || [],
          cardTransactionsData || [],
        );
        if (isMounted) {
          setBills(sortBillsByDate(billsData || []));
          setTransactions(transactionsData || []);
          setUserCards(cardsData || []);
          setCardTransactions(reconciledCardTransactions);
          setIsLoading(false);
        }

        const generatedMonthlyBills = await syncMonthlyBillAccountOccurrences(
          new Date(),
          billsData || [],
        );
        const availableBills = [...billsData, ...generatedMonthlyBills];
        const invoiceSummaries = getCreditCardInvoiceSummaries(
          cardsData || [],
          reconciledCardTransactions,
        );
        const hasExistingInvoiceBill = (cardId: string, periodKey: string) => {
          return availableBills.some(
            (bill) =>
              bill.creditCardId === cardId &&
              bill.creditCardInvoicePeriodKey === periodKey,
          );
        };
        const syncedInvoiceBills = await syncCreditCardInvoiceBills(
          invoiceSummaries
            .filter(
              ({ card, periodKey, totalAmount, isPaid }) =>
                totalAmount > 0 &&
                (!isPaid || hasExistingInvoiceBill(card.id, periodKey)),
            )
            .map(
              ({
                card,
                periodKey,
                dueDate,
                invoiceAmount,
                totalAmount,
                isPaid,
                paymentTransactionId,
                paidAt,
              }) => ({
                creditCardId: card.id,
                creditCardInvoicePeriodKey: periodKey,
                description: `Fatura do cartão ${getCreditCardName(card.bankKey)}`,
                amount: isPaid ? totalAmount : invoiceAmount,
                dueDate,
                status: isPaid ? "paid" : "pending",
                ...(isPaid && { paymentTransactionId, paidAt }),
              }),
            ),
          availableBills,
        );
        const billsById = new Map<string, BillAccount>();

        availableBills.forEach((bill) => billsById.set(bill.id, bill));
        syncedInvoiceBills.forEach((bill) => billsById.set(bill.id, bill));

        if (isMounted) {
          setBills(sortBillsByDate(Array.from(billsById.values())));
          setIsLoading(false);
        }
      } catch (error) {
        console.error("Error fetching data:", error);
        if (isMounted) setIsLoading(false);
      }
    };

    void fetchData();

    return () => {
      isMounted = false;
    };
  }, [user, loading]);

  const calculateProjection = () => {
    const { start, end } = getCurrentMonthRange();

    const currentMonthTransactions = transactions.filter(
      (t) => t.date >= start && t.date <= end,
    );
    const totalBalance = currentMonthTransactions.reduce(
      (acc, t) => acc + t.amount,
      0,
    );

    const filteredBills = getFilteredBills();
    const totalPending = filteredBills.reduce((acc, b) => {
      if (b.status === "paid") return acc;
      return acc + b.amount;
    }, 0);

    const projectedBalance = totalBalance - totalPending;

    return { totalBalance, totalPending, projectedBalance };
  };

  const { totalBalance, totalPending, projectedBalance } =
    calculateProjection();

  const resetForm = () => {
    setDescription("");
    setAmount(0);
    setDueDate("");
    setRecurrence("unique");
    setInstallments(1);
    setDateError("");
    setCreditCardId("");
    setCreditCardInvoicePeriodKey("");
  };

  const getCardsWithOpenInvoices = () => {
    const today = getTodayDate_YYYYMMDD();

    return getCreditCardInvoiceSummaries(userCards, cardTransactions)
      .filter(({ invoiceAmount, isPaid }) => invoiceAmount > 0 && !isPaid)
      .sort((a, b) => {
        const dueDateComparison = a.dueDate.localeCompare(b.dueDate);
        if (dueDateComparison !== 0) return dueDateComparison;
        return a.periodKey.localeCompare(b.periodKey);
      })
      .filter((_, index, invoices) => {
        const firstFutureInvoiceIndex = invoices.findIndex(
          (invoice) => invoice.dueDate >= today,
        );
        return (
          firstFutureInvoiceIndex === -1 || index >= firstFutureInvoiceIndex
        );
      });
  };

  const handleSelectCardSuggestion = (
    card: UserCreditCard,
    invoiceAmount: number,
    periodKey: string,
    invoiceDueDate: string,
  ) => {
    const cardName = BANKS[card.bankKey as BankKey]?.name || card.bankKey;
    setDescription(`Fatura do cartão ${cardName}`);
    setAmount(invoiceAmount);
    setCreditCardId(card.id);
    setCreditCardInvoicePeriodKey(periodKey);
    setDueDate(invoiceDueDate);
    setRecurrence("unique");
    setDateError("");
    setIsDescriptionFocused(false);
  };

  const handleDueDateChange = (newDate: string) => {
    const today = getTodayDate_YYYYMMDD();
    if (newDate < today) {
      setDateError("A data de vencimento não pode ser menor que a data atual");
    } else {
      setDateError("");
    }
    setDueDate(newDate);
  };

  const handleAddBill = async () => {
    if (dateError || !dueDate || dueDate < getTodayDate_YYYYMMDD()) {
      setDateError("A data de vencimento não pode ser menor que a data atual");
      return;
    }

    if (!description || !amount) return;

    setIsProcessing(true);

    try {
      if (recurrence === "monthly") {
        const newBill = await createMonthlyBillAccountSeries({
          description,
          amount,
          dueDate,
        });
        const generatedBills = await syncMonthlyBillAccountOccurrences();
        setBills((prev) =>
          sortBillsByDate([
            ...prev.filter((bill) => bill.id !== newBill.id),
            newBill,
            ...generatedBills,
          ]),
        );
      } else if (recurrence === "installments" && installments > 1) {
        for (let i = 1; i <= installments; i++) {
          const billData: BillAccountDto = {
            description: `${description} (${i}/${installments})`,
            amount: amount / installments,
            dueDate,
            status: "pending",
            recurrence: "installments",
            currentInstallment: i,
            installments,
            ...(creditCardId && { creditCardId }),
            ...(creditCardInvoicePeriodKey && { creditCardInvoicePeriodKey }),
          };
          const newBill = await createBillAccount(billData);
          setBills((prev) => sortBillsByDate([...prev, newBill]));
        }
      } else {
        const billData: BillAccountDto = {
          description,
          amount,
          dueDate,
          status: "pending",
          recurrence,
          ...(creditCardId && { creditCardId }),
          ...(creditCardInvoicePeriodKey && { creditCardInvoicePeriodKey }),
        };
        const newBill =
          creditCardId && creditCardInvoicePeriodKey
            ? (
                await syncCreditCardInvoiceBills([
                  {
                    creditCardId,
                    creditCardInvoicePeriodKey,
                    description,
                    amount,
                    dueDate,
                    status: "pending",
                  },
                ])
              )[0]
            : await createBillAccount(billData);
        setBills((prev) =>
          sortBillsByDate([
            ...prev.filter((bill) => bill.id !== newBill.id),
            newBill,
          ]),
        );
      }

      resetForm();
      setIsDialogOpen(false);
    } catch (error) {
      console.error("Error creating bill:", error);
    } finally {
      setIsProcessing(false);
    }
  };

  const handlePayBill = async () => {
    if (!selectedBillForPayment) return;

    if (isCreditCardInvoiceBill(selectedBillForPayment)) {
      await handleConfirmPayment(true);
      return;
    }

    setShowAddTransactionDialog(true);
  };

  const handleConfirmPayment = async (addTransaction: boolean) => {
    if (!selectedBillForPayment) return;

    setIsProcessing(true);
    setBillPaymentError("");

    try {
      if (addTransaction || isCreditCardInvoiceBill(selectedBillForPayment)) {
        await payBillAccount(
          selectedBillForPayment.id,
          paymentDate,
          isCreditCardInvoiceBill(selectedBillForPayment)
            ? billPaymentAmount
            : undefined,
          isCreditCardInvoiceBill(selectedBillForPayment)
            ? billPaymentInterest
            : undefined,
        );
      } else {
        await updateBillAccount(selectedBillForPayment.id, { status: "paid" });
      }

      if (isCreditCardInvoiceBill(selectedBillForPayment)) {
        const [updatedBills, updatedTransactions, updatedCards, updatedCardTx] =
          await Promise.all([
            getBillAccounts(),
            getTransaction(),
            getUserCreditCards(),
            getCardTransaction(),
          ]);
        setBills(sortBillsByDate(updatedBills));
        setTransactions(updatedTransactions);
        setUserCards(updatedCards);
        setCardTransactions(updatedCardTx);
      } else {
        setBills((prev) =>
          prev.map((bill) =>
            bill.id === selectedBillForPayment.id
              ? { ...bill, status: "paid" }
              : bill,
          ),
        );
      }
      setIsPaymentDialogOpen(false);
      setShowAddTransactionDialog(false);
      setSelectedBillForPayment(null);
    } catch (error) {
      console.error("Error paying bill:", error);
      setBillPaymentError(
        error instanceof Error
          ? error.message
          : "Não foi possível registrar o pagamento",
      );
    } finally {
      setIsProcessing(false);
    }
  };

  const handleDeleteBill = async (bill: BillAccount) => {
    if (bill.recurringSeriesId) {
      setBillToDelete(bill);
      setIsDeleteDialogOpen(true);
      return;
    }

    const confirmationMessage = isCreditCardInvoiceBill(bill)
      ? "Remover esta fatura apenas da lista de contas a pagar?"
      : "Tem certeza que deseja deletar esta conta?";
    if (!confirm(confirmationMessage)) return;

    try {
      if (isCreditCardInvoiceBill(bill)) {
        await hideBillAccountFromList(bill.id);
        setBills((prev) =>
          prev.map((currentBill) =>
            currentBill.id === bill.id
              ? { ...currentBill, hiddenFromBills: true }
              : currentBill,
          ),
        );
        return;
      }

      await deleteBillAccount(bill.id);
      setBills((prev) =>
        prev.filter((currentBill) => currentBill.id !== bill.id),
      );
    } catch (error) {
      console.error("Error deleting bill:", error);
    }
  };

  const handleDeleteMonthlyBill = async (scope: "month" | "series") => {
    if (!billToDelete?.recurringSeriesId) return;

    setIsProcessing(true);
    try {
      if (scope === "series") {
        await deleteMonthlyBillAccountSeries(billToDelete.recurringSeriesId);
        setBills((prev) =>
          prev.filter(
            (bill) => bill.recurringSeriesId !== billToDelete.recurringSeriesId,
          ),
        );
      } else {
        await deleteMonthlyBillAccountOccurrence(billToDelete.id);
        setBills((prev) => prev.filter((bill) => bill.id !== billToDelete.id));
      }
      setIsDeleteDialogOpen(false);
      setBillToDelete(null);
    } catch (error) {
      console.error("Error deleting monthly bill:", error);
    } finally {
      setIsProcessing(false);
    }
  };

  const handleUnpayBill = async (billId: string) => {
    const bill = bills.find((currentBill) => currentBill.id === billId);
    const legacyPaymentCandidates = bill
      ? getLegacyBillPaymentCandidates(bill, transactions)
      : [];
    const legacyPayment = legacyPaymentCandidates[0];
    let legacyPaymentTransactionId: string | undefined;

    if (legacyPayment) {
      const transactionDate = new Date(
        `${legacyPayment.date}T12:00:00`,
      ).toLocaleDateString("pt-BR");
      const similarTransactionsMessage =
        legacyPaymentCandidates.length > 1
          ? ` Foram encontradas ${legacyPaymentCandidates.length} transações compatíveis; será usada a mais próxima do vencimento.`
          : "";
      const shouldRemoveLegacyPayment = confirm(
        `Este pagamento foi registrado antes da atualização.${similarTransactionsMessage}\n\n` +
          `A transação "${legacyPayment.description}", de ${formatCurrency(Math.abs(legacyPayment.amount))}, ` +
          `em ${transactionDate}, também será removida. Deseja continuar?`,
      );

      if (!shouldRemoveLegacyPayment) return;
      legacyPaymentTransactionId = legacyPayment.id;
    }

    let paymentEntryId: string | undefined;
    if (bill?.creditCardId && bill.creditCardInvoicePeriodKey) {
      const invoicePayments = getInvoicePayments(
        userCards.find((card) => card.id === bill.creditCardId)?.invoices?.[
          bill.creditCardInvoicePeriodKey
        ],
      );

      if (invoicePayments.length > 1) {
        const options = invoicePayments
          .map(
            (payment, index) =>
              `${index + 1}) ${new Date(`${payment.paidAt}T12:00:00`).toLocaleDateString("pt-BR")} - ${formatCurrency(payment.amount)}${payment.rolledOver ? " (parcial)" : ""}`,
          )
          .join("\n");
        const answer = window.prompt(
          `Esta fatura tem ${invoicePayments.length} pagamentos. Qual deseja desfazer?\n\n${options}`,
          String(invoicePayments.length),
        );
        if (answer === null) return;

        const selectedPayment = invoicePayments[Number(answer) - 1];
        if (!selectedPayment) return;
        paymentEntryId = selectedPayment.id;
      }
    }

    setIsProcessing(true);
    try {
      await unpayBillAccount(billId, legacyPaymentTransactionId, paymentEntryId);
      const [updatedBills, updatedTransactions, updatedCards] =
        await Promise.all([
          getBillAccounts(),
          getTransaction(),
          getUserCreditCards(),
        ]);

      setBills(sortBillsByDate(updatedBills));
      setTransactions(updatedTransactions);
      setUserCards(updatedCards);
    } catch (error) {
      console.error("Error unpaying bill:", error);
    } finally {
      setIsProcessing(false);
    }
  };

  const openPaymentDialog = (bill: BillAccount) => {
    setSelectedBillForPayment(bill);
    setPaymentDate(getTodayDate_YYYYMMDD());
    setBillPaymentAmount(bill.amount);
    setBillPaymentInterest(0);
    setBillPaymentError("");
    setIsPaymentDialogOpen(true);
  };

  const handleRecurrenceChange = (value: string) => {
    if (value === "unique" || value === "monthly" || value === "installments") {
      setRecurrence(value);
    }
  };

  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-4 sm:gap-6 sm:px-6 sm:py-6">
      <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
        <DialogContent className="sm:max-w-106">
          <DialogHeader>
            <DialogTitle>Adicionar nova conta</DialogTitle>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <div className="relative">
              <Input
                type="text"
                placeholder="Descrição"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                onFocus={() => setIsDescriptionFocused(true)}
                onBlur={() =>
                  setTimeout(() => setIsDescriptionFocused(false), 150)
                }
              />
              {isDescriptionFocused &&
                getCardsWithOpenInvoices().length > 0 && (
                  <div className="absolute top-full left-0 right-0 z-10 mt-1 rounded-lg border border-border/60 bg-white shadow-lg dark:bg-slate-900">
                    {getCardsWithOpenInvoices().map(
                      ({ card, invoiceAmount, periodKey, dueDate }) => (
                        <button
                          key={`${card.id}-${periodKey}`}
                          onClick={() =>
                            handleSelectCardSuggestion(
                              card,
                              invoiceAmount,
                              periodKey,
                              dueDate,
                            )
                          }
                          className="w-full px-3 py-1 text-left hover:bg-[#F8FAFC] dark:hover:bg-white/10 border-b border-border/30 last:border-b-0 transition-colors"
                        >
                          <p className="text-sm text-[#0F172A] dark:text-white">
                            Fatura do cartão{" "}
                            {BANKS[card.bankKey as BankKey]?.name ||
                              card.bankKey}
                          </p>
                        </button>
                      ),
                    )}
                  </div>
                )}
            </div>
            <Input
              type="number"
              placeholder="Valor"
              value={amount || ""}
              onChange={(e) => setAmount(Number(e.target.value))}
            />
            <div>
              <Input
                type="date"
                placeholder="Data de vencimento"
                value={dueDate}
                onChange={(e) => handleDueDateChange(e.target.value)}
              />
              {dateError && (
                <p className="mt-1 text-xs text-rose-500">{dateError}</p>
              )}
            </div>

            <Select value={recurrence} onValueChange={handleRecurrenceChange}>
              <SelectTrigger className="w-full">
                <SelectValue placeholder="Tipo de recorrência" />
              </SelectTrigger>
              <SelectContent>
                <SelectGroup>
                  <SelectLabel>Recorrência</SelectLabel>
                  <SelectItem value="unique">Única</SelectItem>
                  <SelectItem value="monthly">Fixa Mensal</SelectItem>
                  <SelectItem value="installments">Parcelada</SelectItem>
                </SelectGroup>
              </SelectContent>
            </Select>

            {recurrence === "installments" && (
              <Input
                type="number"
                placeholder="Quantidade de parcelas"
                value={installments}
                onChange={(e) => setInstallments(Number(e.target.value))}
                min="2"
              />
            )}
          </div>
          <DialogFooter>
            <Button
              onClick={handleAddBill}
              type="button"
              disabled={
                !description ||
                !amount ||
                !dueDate ||
                !!dateError ||
                isProcessing
              }
              className="w-full sm:w-auto"
            >
              <span>{isProcessing ? "Criando..." : "Criar conta"}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={isPaymentDialogOpen} onOpenChange={setIsPaymentDialogOpen}>
        <DialogContent className="sm:max-w-106">
          <DialogHeader>
            <DialogTitle>
              {selectedBillForPayment &&
              isCreditCardInvoiceBill(selectedBillForPayment)
                ? "Pagar fatura"
                : "Pagar conta"}
            </DialogTitle>
          </DialogHeader>
          {selectedBillForPayment && (
            <div className="grid gap-4 py-4">
              <div className="rounded-2xl border border-border/60 bg-[#F8FAFC] px-4 py-4 dark:bg-white/5">
                <p className="text-xs uppercase tracking-[0.22em] text-[#94A3BB]">
                  {isCreditCardInvoiceBill(selectedBillForPayment)
                    ? "Saldo a pagar"
                    : "Valor da conta"}
                </p>
                <p className="mt-2 text-2xl font-semibold text-[#0F172A] dark:text-white">
                  {formatCurrency(selectedBillForPayment.amount)}
                </p>
              </div>

              {isCreditCardInvoiceBill(selectedBillForPayment) && (
                <>
                  <div className="grid gap-2">
                    <label className="text-sm font-medium text-[#334155] dark:text-[#E2E8F0]">
                      Valor a pagar
                    </label>
                    <Input
                      type="number"
                      min="0.01"
                      step="0.01"
                      max={selectedBillForPayment.amount}
                      value={billPaymentAmount || ""}
                      onChange={(e) => setBillPaymentAmount(Number(e.target.value))}
                    />
                    <div className="flex gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() =>
                          setBillPaymentAmount(selectedBillForPayment.amount)
                        }
                      >
                        Pagar tudo
                      </Button>
                    </div>
                    {billPaymentAmount > selectedBillForPayment.amount + 0.005 ? (
                      <p className="text-sm text-rose-500">
                        O valor não pode ser maior que o saldo a pagar.
                      </p>
                    ) : null}
                  </div>

                  {billPaymentAmount > 0 &&
                  billPaymentAmount < selectedBillForPayment.amount - 0.005 ? (
                    <div className="grid gap-2 rounded-xl border border-amber-500/20 bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-300">
                      <p>
                        {formatCurrency(
                          selectedBillForPayment.amount - billPaymentAmount,
                        )}{" "}
                        serão somados à próxima fatura.
                      </p>
                      <Input
                        type="number"
                        min="0"
                        step="0.01"
                        placeholder="Juros/encargos (opcional)"
                        value={billPaymentInterest || ""}
                        onChange={(e) =>
                          setBillPaymentInterest(Number(e.target.value))
                        }
                      />
                    </div>
                  ) : null}
                </>
              )}

              <Input
                type="date"
                placeholder="Data do pagamento"
                value={paymentDate}
                onChange={(e) => setPaymentDate(e.target.value)}
              />

              {billPaymentError ? (
                <p className="text-sm text-rose-500">{billPaymentError}</p>
              ) : null}
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setIsPaymentDialogOpen(false)}
              className="w-full sm:w-auto"
            >
              Cancelar
            </Button>
            <Button
              type="button"
              onClick={handlePayBill}
              disabled={
                !paymentDate ||
                (selectedBillForPayment &&
                  isCreditCardInvoiceBill(selectedBillForPayment) &&
                  (billPaymentAmount <= 0 ||
                    billPaymentAmount > selectedBillForPayment.amount + 0.005)) ||
                isProcessing
              }
              className="w-full sm:w-auto"
            >
              <span>{isProcessing ? "Pagando..." : "Confirmar pagamento"}</span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={showAddTransactionDialog}
        onOpenChange={setShowAddTransactionDialog}
      >
        <DialogContent className="max-sm:max-w-106 max-md:max-w-xl lg:max-w-202">
          <DialogHeader>
            <DialogTitle>Adicionar gasto às transações?</DialogTitle>
          </DialogHeader>
          <div className="grid gap-4 py-4">
            <p className="text-sm text-[#64748B] dark:text-[#94A3BB]">
              Deseja adicionar o pagamento desta conta automaticamente à sua
              lista de transações?
            </p>
            {selectedBillForPayment && (
              <div className="rounded-2xl border border-border/60 bg-[#F8FAFC] px-4 py-4 dark:bg-white/5">
                <p className="text-sm font-medium text-[#0F172A] dark:text-white">
                  {selectedBillForPayment.description}
                </p>
                <p className="mt-2 text-lg font-semibold text-rose-500">
                  {formatCurrency(selectedBillForPayment.amount)}
                </p>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleConfirmPayment(false)}
              disabled={isProcessing}
              className="w-full md:w-auto"
            >
              {isProcessing ? "Processando..." : "Não, apenas marcar como pago"}
            </Button>
            <Button
              type="button"
              onClick={() => handleConfirmPayment(true)}
              disabled={isProcessing}
              className="w-full md:w-auto"
            >
              <span>
                {isProcessing
                  ? "Processando..."
                  : "Sim, adicionar à transações"}
              </span>
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={isDeleteDialogOpen}
        onOpenChange={(open) => {
          setIsDeleteDialogOpen(open);
          if (!open) setBillToDelete(null);
        }}
      >
        <DialogContent className="sm:max-w-106">
          <DialogHeader>
            <DialogTitle>Remover conta fixa</DialogTitle>
          </DialogHeader>
          <div className="grid gap-3 py-2">
            <p className="text-sm text-[#64748B] dark:text-[#94A3BB]">
              {billToDelete
                ? `“${billToDelete.description}” é uma conta fixa mensal. Escolha o que deseja remover.`
                : ""}
            </p>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setIsDeleteDialogOpen(false)}
              disabled={isProcessing}
              className="w-full sm:w-auto"
            >
              Cancelar
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => handleDeleteMonthlyBill("month")}
              disabled={isProcessing}
              className="w-full sm:w-auto"
            >
              Apenas este mês
            </Button>
            <Button
              type="button"
              onClick={() => handleDeleteMonthlyBill("series")}
              disabled={isProcessing}
              className="w-full sm:w-auto"
            >
              Todos os meses
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <section className="surface-card p-4 sm:p-7">
        <div className="flex items-center justify-between gap-4 lg:items-end">
          <div className="space-y-1.5 sm:space-y-2">
            <span className="inline-flex rounded-full border border-[#22C55E]/20 bg-[#22C55E]/10 px-3 py-1 text-xs font-medium text-[#15803D] sm:px-4 sm:py-2 sm:text-sm dark:text-[#4ADE80]">
              Agenda financeira
            </span>
            <h1 className="text-2xl font-semibold tracking-tight text-[#0F172A] sm:text-3xl dark:text-white">
              Contas a Pagar
            </h1>
            <p className="hidden max-w-2xl text-sm leading-6 text-[#64748B] sm:block dark:text-[#94A3BB]">
              Acompanhe suas contas a pagar, visualize seu saldo projetado e
              registre novos compromissos financeiros.
            </p>
          </div>
          <Dialog open={isDialogOpen} onOpenChange={setIsDialogOpen}>
            <DialogTrigger asChild>
              <Button className="shrink-0">
                <FiPlusCircle className="text-base" />
                <span>Nova conta</span>
              </Button>
            </DialogTrigger>
          </Dialog>
        </div>
      </section>

      <section className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <div className="flex items-center gap-2 overflow-x-auto pb-1 sm:flex-wrap sm:overflow-visible sm:pb-0">
          <Button
            variant={statusFilter === "all" ? "default" : "outline"}
            onClick={() => setStatusFilter("all")}
            size="sm"
            className="shrink-0 rounded-full"
          >
            Todas
          </Button>
          <Button
            variant={statusFilter === "paid" ? "default" : "outline"}
            onClick={() => setStatusFilter("paid")}
            size="sm"
            className="shrink-0 rounded-full"
          >
            Pagas
          </Button>
          <Button
            variant={statusFilter === "pending" ? "default" : "outline"}
            onClick={() => setStatusFilter("pending")}
            size="sm"
            className="shrink-0 rounded-full"
          >
            A Pagar
          </Button>
          <Button
            variant={statusFilter === "overdue" ? "default" : "outline"}
            onClick={() => setStatusFilter("overdue")}
            size="sm"
            className="shrink-0 rounded-full"
          >
            Vencidas
          </Button>
        </div>
        <div className="flex items-center gap-2 overflow-x-auto pb-1 sm:flex-wrap sm:overflow-visible sm:pb-0">
          <Button
            variant={periodFilter === "current" ? "default" : "outline"}
            onClick={() => setPeriodFilter("current")}
            size="sm"
            className="shrink-0 rounded-full"
          >
            Mês Atual
          </Button>
          <Button
            variant={periodFilter === "next" ? "default" : "outline"}
            onClick={() => setPeriodFilter("next")}
            size="sm"
            className="shrink-0 rounded-full"
          >
            Próximo Mês
          </Button>
          <Button
            variant={periodFilter === "all" ? "default" : "outline"}
            onClick={() => setPeriodFilter("all")}
            size="sm"
            className="shrink-0 rounded-full"
          >
            Todos os Meses
          </Button>
          <Select
            value={periodFilter === "custom" ? customMonth : ""}
            onValueChange={(val) => {
              setPeriodFilter("custom");
              setCustomMonth(val);
            }}
          >
            <SelectTrigger className="h-9 w-37 shrink-0 rounded-full">
              <SelectValue placeholder="Mês específico" />
            </SelectTrigger>
            <SelectContent>
              {Array.from({ length: 12 }).map((_, i) => {
                const d = new Date();
                const y = d.getFullYear();
                const val = `${y}-${String(i + 1).padStart(2, "0")}`;
                const dateObj = new Date(y, i, 1);
                const label = dateObj.toLocaleDateString("pt-BR", {
                  month: "long",
                  year: "numeric",
                });
                return (
                  <SelectItem key={val} value={val}>
                    {label.charAt(0).toUpperCase() + label.slice(1)}
                  </SelectItem>
                );
              })}
            </SelectContent>
          </Select>
        </div>
      </section>

      <section className="grid grid-cols-2 gap-3 sm:gap-4 md:grid-cols-3">
        {loading || isLoading ? (
          <>
            <Skeleton className="h-24 sm:h-32" />
            <Skeleton className="h-24 sm:h-32" />
            <Skeleton className="col-span-2 h-24 sm:h-32 md:col-span-1" />
          </>
        ) : (
          <>
            <div className="surface-card flex flex-col justify-between gap-2 p-4 sm:p-6">
              <div className="min-w-0">
                <p className="text-[11px] uppercase tracking-[0.18em] text-[#94A3BB] sm:text-xs sm:tracking-[0.22em]">
                  Saldo do mês Atual
                </p>
                <h2 className="mt-1.5 truncate text-lg font-semibold text-[#0F172A] sm:mt-3 sm:text-3xl dark:text-white">
                  {formatCurrency(totalBalance)}
                </h2>
              </div>
            </div>

            <div className="surface-card flex flex-col justify-between gap-2 p-4 sm:p-6">
              <div className="min-w-0">
                <p className="text-[11px] uppercase tracking-[0.18em] text-[#94A3BB] sm:text-xs sm:tracking-[0.22em]">
                  Total a Pagar
                </p>
                <h2 className="mt-1.5 truncate text-lg font-semibold text-rose-500 sm:mt-3 sm:text-3xl dark:text-rose-300">
                  {formatCurrency(totalPending)}
                </h2>
              </div>
            </div>

            <div className="surface-card col-span-2 flex flex-col justify-between gap-2 p-4 sm:p-6 md:col-span-1">
              <div className="min-w-0">
                <p className="text-[11px] uppercase tracking-[0.18em] text-[#94A3BB] sm:text-xs sm:tracking-[0.22em]">
                  Saldo do mês Projetado
                </p>
                <h2
                  className={`mt-1.5 truncate text-xl font-semibold sm:mt-3 sm:text-3xl ${
                    projectedBalance >= 0
                      ? "text-[#22C55E] dark:text-[#4ADE80]"
                      : "text-rose-500 dark:text-rose-300"
                  }`}
                >
                  {formatCurrency(projectedBalance)}
                </h2>
              </div>
            </div>
          </>
        )}
      </section>

      <section className="surface-card p-4 sm:p-6">
        {loading || isLoading ? (
          <div className="space-y-3 sm:space-y-4">
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
            <Skeleton className="h-24" />
          </div>
        ) : getFilteredBills().length === 0 ? (
          <div className="rounded-2xl border border-dashed border-border/70 px-4 py-8 text-center">
            <p className="text-sm text-[#64748B] dark:text-[#94A3BB]">
              Nenhuma conta encontrada para os filtros selecionados.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {getFilteredBills().map((bill) => {
              const billStatus = getBillStatus(bill);
              const statusLabel = getStatusLabel(billStatus);
              const statusColor = getStatusColor(billStatus);
              const isPending = bill.status === "pending";

              return (
                <div
                  key={bill.id}
                  className="flex flex-col gap-3 rounded-2xl border border-border/40 p-3.5 transition-colors hover:bg-white/50 sm:flex-row sm:items-center sm:justify-between sm:rounded-xl sm:p-4 dark:hover:bg-white/5"
                >
                  <div className="flex items-start justify-between gap-3 sm:flex-1 sm:items-center sm:gap-4">
                    <div className="flex min-w-0 flex-1 items-center gap-3 sm:gap-4">
                      <div
                        className={`h-2.5 w-2.5 shrink-0 rounded-full sm:h-3 sm:w-3 ${
                          billStatus === "paid"
                            ? "bg-[#22C55E]"
                            : billStatus === "overdue"
                              ? "bg-rose-500"
                              : billStatus === "due-soon"
                                ? "bg-amber-500"
                                : "bg-border"
                        }`}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-semibold text-[#0F172A] sm:text-base dark:text-white">
                          {bill.description}
                        </p>
                        <p className="text-xs text-[#64748B] sm:text-sm dark:text-[#94A3BB]">
                          Vence em {formatDisplayDate(bill.dueDate)}
                        </p>
                      </div>
                    </div>

                    <div className="shrink-0 text-right sm:hidden">
                      <p className="text-base font-semibold text-[#0F172A] dark:text-white">
                        {formatCurrency(bill.amount)}
                      </p>
                      <span
                        className={`mt-0.5 inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${statusColor}`}
                      >
                        {statusLabel}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-3 border-t border-border/40 pt-2.5 sm:border-t-0 sm:pt-0">
                    <div className="hidden text-right sm:block">
                      <p className="text-lg font-semibold text-[#0F172A] dark:text-white">
                        {formatCurrency(bill.amount)}
                      </p>
                      <span
                        className={`inline-flex rounded-full border px-2 py-1 text-xs font-semibold ${statusColor}`}
                      >
                        {statusLabel}
                      </span>
                    </div>

                    <div className="flex w-full gap-2 sm:w-auto">
                      {isPending ? (
                        <>
                          <Button
                            size="sm"
                            onClick={() => openPaymentDialog(bill)}
                            className="h-8 flex-1 sm:flex-initial"
                          >
                            Pagar
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={() => handleDeleteBill(bill)}
                            className="h-8 flex-1 sm:flex-initial"
                          >
                            Remover
                          </Button>
                        </>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => handleUnpayBill(bill.id)}
                          className="h-8 w-full sm:w-auto"
                        >
                          Desfazer Pag.
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
};
