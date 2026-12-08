"use client";
import { ChangeEvent, FC, useEffect, useState } from "react";
import { IoIosArrowRoundUp, IoIosArrowRoundDown } from "react-icons/io";
import { AiOutlineLoading3Quarters } from "react-icons/ai";
import { FiMinusCircle, FiPlusCircle } from "react-icons/fi";
import { FaWhatsapp } from "react-icons/fa";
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
import { TransactionItem, TransactionHeader } from "./transactions";
import {
  DonutChart,
  GraphicListItem,
  separateAmountByCategory,
} from "./graphic";
import { useAuthState } from "react-firebase-hooks/auth";
import Period from "./period";
import { Transaction } from "@/lib/entities/transaction";
import { BillAccount } from "@/lib/entities/billAccount";
import {
  createTransaction,
  deleteTransaction,
  getTransaction,
  TransactionDto,
} from "@/lib/services/transactions";
import {
  getBillAccounts,
  syncCreditCardInvoiceBills,
} from "@/lib/services/billAccounts";
import {
  getCardTransaction,
  reconcilePaidCardTransactions,
} from "@/lib/services/cardTransactions";
import { CardTransaction } from "@/lib/entities/cardTransaction";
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
import { auth } from "@/lib/firebase";
import { TransactionsLoadings } from "../loadings/TrasactionsLoadings";
import { Skeleton } from "@/components/ui/skeleton";
import { ValuesLoadings } from "../loadings/ValuesLoadings";
import { formatCurrency } from "@/lib/utils";
import { getUserCreditCards } from "@/lib/services/userCreditCards";
import { createCardTransaction } from "@/lib/services/cardTransactions";
import { BANKS, BankKey, isBankKey } from "@/app/CreditCard/banks";
import { UserCreditCard } from "@/lib/entities/userCreditCard";
import {
  EXPENSE_CATEGORIES,
  INCOME_CATEGORIES,
} from "@/lib/transactionCategories";

import {
  computeInvoiceBalance,
  getInvoicePeriodsWithBalance,
} from "@/lib/creditCards/invoiceBalance";
import { getCachedData } from "@/lib/services/clientCache";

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

const getCreditCardInvoiceSummaries = (
  cards: UserCreditCard[],
  transactions: CardTransaction[],
): CreditCardInvoiceSummary[] => {
  return cards.flatMap((card) => {
    if (!isValidBillingDay(card.closingDay) || !isValidBillingDay(card.dueDay)) {
      return [];
    }

    const closingDay = card.closingDay;
    const dueDay = card.dueDay;
    const cardItems = transactions.filter(
      (transaction) => getCreditCardBankKey(transaction.card) === card.bankKey,
    );
    const cardPaidPeriodKeys = getCardPaidPeriodKeys(card.invoices, cardItems);
    const totalsByPeriod = cardItems.reduce<Record<string, number>>(
      (totals, item) => {
        const periodKey = getTransactionInvoicePeriodKey(
          item,
          closingDay,
          dueDay,
          cardPaidPeriodKeys,
        );
        totals[periodKey] = (totals[periodKey] || 0) + Math.abs(item.amount);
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

const syncDashboardCreditCardInvoices = async (
  cards: UserCreditCard[],
  cardTransactions: import("@/lib/entities/cardTransaction").CardTransaction[],
  existingBills: BillAccount[],
): Promise<BillAccount[]> => {
  const invoiceSummaries = getCreditCardInvoiceSummaries(cards, cardTransactions);
  const syncedBills = await syncCreditCardInvoiceBills(
    invoiceSummaries
      .filter(({ card, periodKey, totalAmount, isPaid }) =>
        totalAmount > 0 &&
        (!isPaid || existingBills.some((bill) =>
          bill.creditCardId === card.id &&
          bill.creditCardInvoicePeriodKey === periodKey,
        )),
      )
      .map(({ card, periodKey, dueDate, invoiceAmount, totalAmount, isPaid, paymentTransactionId, paidAt }) => ({
        creditCardId: card.id,
        creditCardInvoicePeriodKey: periodKey,
        description: "Fatura do cartão " + getCreditCardName(card.bankKey),
        amount: isPaid ? totalAmount : invoiceAmount,
        dueDate,
        status: isPaid ? "paid" : "pending",
        ...(isPaid && { paymentTransactionId, paidAt }),
      })),
    existingBills,
  );
  const billsById = new Map<string, BillAccount>(existingBills.map((bill) => [bill.id, bill]));
  syncedBills.forEach((bill) => billsById.set(bill.id, bill));
  return Array.from(billsById.values());
};
export const Main: FC = () => {
  const [text, setText] = useState("");
  const [category, setCategory] = useState("");
  const [price, setPrice] = useState(0);
  const [date, setDate] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("pix");
  const [selectedCreditCard, setSelectedCreditCard] = useState("");
  const [userCards, setUserCards] = useState<UserCreditCard[]>([]);
  const [allItems, setAllItems] = useState<Transaction[]>([]);
  const [bills, setBills] = useState<BillAccount[]>([]);
  const [user, authLoading] = useAuthState(auth);
  const [isDataLoading, setIsDataLoading] = useState(true);
  const [hasHydratedCache, setHasHydratedCache] = useState(false);
  const loading = !hasHydratedCache && (authLoading || isDataLoading);
  const [selectedMonth, setSelectedMonth] = useState<number>(
    () => new Date().getMonth() + 1,
  );
  const [activeFilter, setActiveFilter] = useState("month");
  const [isIncomeDialogOpen, setIsIncomeDialogOpen] = useState(false);
  const [isExpenseDialogOpen, setIsExpenseDialogOpen] = useState(false);

  const visibleAddedCardKeys = userCards.reduce<BankKey[]>((keys, c) => {
    if (isBankKey(c.bankKey)) keys.push(c.bankKey);
    return keys;
  }, []);
  const userCreditCards = (Object.keys(BANKS) as BankKey[])
    .filter((k) => visibleAddedCardKeys.includes(k))
    .map((k) => [k, BANKS[k]] as const);

  const sortItemByDate = (items: Transaction[]): Transaction[] => {
    return [...items].sort(
      (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
    );
  };

  const calculateTotals = (
    items: Transaction[],
  ): { income: number; expense: number; balance: number } => {
    let totalIncome = 0;
    let totalExpense = 0;

    items.forEach((item) => {
      if (item.amount > 0) {
        totalIncome += item.amount;
      } else {
        totalExpense += Math.abs(item.amount);
      }
    });

    return {
      income: totalIncome,
      expense: totalExpense,
      balance: totalIncome - totalExpense,
    };
  };

  const calculatePendingBills = (): number => {
    return bills
      .filter((bill) => bill.status === "pending")
      .filter((bill) => !bill.hiddenFromBills)
      .filter((bill) => {
        const [year, month] = bill.dueDate.split("-").map(Number);
        const currentYear = new Date().getFullYear();
        return year === currentYear && month === selectedMonth;
      })
      .reduce((acc, bill) => acc + bill.amount, 0);
  };

  const resetForm = () => {
    setText("");
    setPrice(0);
    setCategory("");
    setDate("");
    setPaymentMethod("pix");
    setSelectedCreditCard("");
  };

  const handleTextChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const newValue = event.target.value;
    setText(newValue);
  };

  const handleCategoryChange = (value: string): void => {
    setCategory(value);
  };

  const handleDateChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const newValue = event.target.value;
    setDate(newValue);
  };

  const handlePriceChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const newValue = +event.target.value;
    setPrice(newValue);
  };

  useEffect(() => {
    if (typeof window === "undefined") return;
    const cachedTx = getCachedData<Transaction[]>("transactions", user?.uid);
    const cachedBills = getCachedData<BillAccount[]>("billAccounts", user?.uid);
    const cachedCards = getCachedData<UserCreditCard[]>(
      "userCreditCards",
      user?.uid,
    );

    if (cachedTx) {
      setAllItems(
        [...cachedTx].sort(
          (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
        ),
      );
    }
    if (cachedBills) {
      setBills(cachedBills);
    }
    if (cachedCards) {
      setUserCards(cachedCards.filter(({ bankKey }) => isBankKey(bankKey)));
    }
    if (cachedTx || cachedBills) {
      setHasHydratedCache(true);
      setIsDataLoading(false);
    }
  }, [user?.uid]);

  useEffect(() => {
    if (authLoading || !user || typeof window === "undefined") return;

    let isMounted = true;

    const fetchTransactions = async () => {
      try {
        const transactionsPromise = getTransaction().then((transactionsData) => {
          if (!isMounted) return transactionsData;
          const sortedItems = [...(transactionsData || [])].sort(
            (a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
          );
          setAllItems(sortedItems);
          setIsDataLoading(false);
          return transactionsData;
        });

        const billsPromise = getBillAccounts().then((billsData) => {
          if (isMounted && billsData) {
            setBills(billsData);
          }
          return billsData;
        });

        const [, billsData, cardsData, cardTransactionsData] =
          await Promise.all([
            transactionsPromise,
            billsPromise,
            getUserCreditCards(),
            getCardTransaction(),
          ]);

        if (isMounted && cardsData) {
          setUserCards(cardsData.filter(({ bankKey }) => isBankKey(bankKey)));
        }

        const reconciledCardTransactions = await reconcilePaidCardTransactions(
          cardsData || [],
          cardTransactionsData || [],
        );

        const syncedBills = await syncDashboardCreditCardInvoices(
          cardsData || [],
          reconciledCardTransactions,
          billsData || [],
        );
        if (isMounted) {
          setBills(syncedBills);
          setIsDataLoading(false);
        }
      } catch (error) {
        console.error("Error fetching transactions:", error);
        if (isMounted) {
          setIsDataLoading(false);
        }
      }
    };

    void fetchTransactions();

    return () => {
      isMounted = false;
    };
  }, [user, authLoading]);

  const currentYear = new Date().getFullYear();
  const filterItems = sortItemByDate(
    allItems.filter((item) => {
      const [year, month] = item.date.split("-").map(Number);

      if (activeFilter === "year") {
        return year === currentYear;
      }

      return year === currentYear && month === selectedMonth;
    }),
  );

  const { income, expense, balance } = calculateTotals(filterItems);

  const handleDeleteItem = async (id: string) => {
    if (typeof window === "undefined") return;

    await deleteTransaction(id);
    setAllItems((currentItems) =>
      currentItems.filter((item) => item.id !== id),
    );
    resetForm();
  };

  const handleAddNewItem = async (IsIncomeDialog: boolean): Promise<void> => {
    const adjustedPrice = IsIncomeDialog ? Math.abs(price) : -Math.abs(price);
    if (!IsIncomeDialog && paymentMethod === "credit_card") {
      if (!selectedCreditCard) return;
      try {
        await createCardTransaction({
          amount: adjustedPrice,
          date,
          card: selectedCreditCard,
          description: text,
          category,
        });
        const [updatedCardTransactions, updatedBills] = await Promise.all([
          getCardTransaction(),
          getBillAccounts(),
        ]);
        const syncedBills = await syncDashboardCreditCardInvoices(
          userCards,
          updatedCardTransactions,
          updatedBills,
        );
        setBills(syncedBills);
        resetForm();
        setIsExpenseDialogOpen(false);
      } catch (error) {
        console.error("Error adding card transaction:", error);
      }
      return;
    }

    const newItem: TransactionDto = {
      amount: adjustedPrice,
      date: date,
      description: text,
      category: category,
      type: IsIncomeDialog ? "income" : "expense",
      paymentMethod: IsIncomeDialog ? "pix" : paymentMethod,
    };

    try {
      const newTransaction = await createTransaction(newItem);
      setAllItems((currentItems) =>
        sortItemByDate([newTransaction, ...currentItems]),
      );
      resetForm();
      if (IsIncomeDialog) {
        setIsIncomeDialogOpen(false);
      } else {
        setIsExpenseDialogOpen(false);
      }
    } catch (error) {
      console.error("Error adding transaction:", error);
    }
  };

  const handleMonthChange = (newMonth: number) => {
    setSelectedMonth(newMonth);
    setActiveFilter("month");
  };

  const thisMonthSelected = () => {
    setActiveFilter("month");
    const thisMonth = new Date().getMonth() + 1;
    setSelectedMonth(thisMonth);
  };

  const lastMonthSelected = () => {
    setActiveFilter("month");
    const lastMonth = new Date().getMonth();
    setSelectedMonth(lastMonth);
  };

  const lastYearFilter = () => {
    setActiveFilter("year");
    setSelectedMonth(0);
  };

  const differenceInPorcentage = () => {
    const filteredItems = allItems.filter((item) => {
      const [year, month] = item.date.split("-").map(Number);
      return year === currentYear && month === selectedMonth;
    });
    const lastItems = allItems.filter((item) => {
      const [year, month] = item.date.split("-").map(Number);
      return year === currentYear && month === new Date().getMonth();
    });

    const totalExpense = filteredItems.reduce(
      (acc, item) => acc + item.amount,
      0,
    );
    const lastExpense = lastItems.reduce((acc, item) => acc + item.amount, 0);

    if (lastExpense === 0) {
      return 0;
    }

    const difference = totalExpense - lastExpense;
    const totalInPorcentage = (difference / Math.abs(lastExpense)) * 100;
    return totalInPorcentage;
  };

  const differenceInPorcentageIncome = () => {
    const filteredItems = allItems.filter((item) => {
      const [year, month] = item.date.split("-").map(Number);
      return year === currentYear && month === selectedMonth && item.amount > 0;
    });
    const lastItems = allItems.filter((item) => {
      const [year, month] = item.date.split("-").map(Number);
      return (
        year === currentYear &&
        month === new Date().getMonth() &&
        item.amount > 0
      );
    });

    const totalIncome = filteredItems.reduce(
      (acc, item) => acc + item.amount,
      0,
    );
    const lastIncome = lastItems.reduce((acc, item) => acc + item.amount, 0);

    if (lastIncome === 0) {
      return 0;
    }

    const difference = totalIncome - lastIncome;
    const totalInPorcentage = (difference / Math.abs(lastIncome)) * 100;
    return totalInPorcentage;
  };

  const differenceInPorcentageExpense = () => {
    const filteredItems = allItems.filter((item) => {
      const [year, month] = item.date.split("-").map(Number);
      return year === currentYear && month === selectedMonth && item.amount < 0;
    });
    const lastItems = allItems.filter((item) => {
      const [year, month] = item.date.split("-").map(Number);
      return (
        year === currentYear &&
        month === new Date().getMonth() &&
        item.amount < 0
      );
    });

    const totalExpense = filteredItems.reduce(
      (acc, item) => acc + item.amount,
      0,
    );
    const lastExpense = lastItems.reduce((acc, item) => acc + item.amount, 0);

    if (lastExpense === 0) {
      return 0;
    }

    const difference = totalExpense - lastExpense;
    const totalInPorcentage = (difference / lastExpense) * 100;
    return totalInPorcentage;
  };

  const differenceInPorcentagePendingBills = () => {
    const currentPending = calculatePendingBills();
    const lastMonthBills = bills
      .filter((bill) => bill.status === "pending")
      .filter((bill) => !bill.hiddenFromBills)
      .filter((bill) => {
        const [year, month] = bill.dueDate.split("-").map(Number);
        const currentYear = new Date().getFullYear();
        const lastMonth = new Date().getMonth();
        return year === currentYear && month === lastMonth;
      })
      .reduce((acc, bill) => acc + bill.amount, 0);

    if (lastMonthBills === 0) {
      return 0;
    }

    const difference = currentPending - lastMonthBills;
    return (difference / lastMonthBills) * 100;
  };

  const results = separateAmountByCategory(filterItems);
  const filterButtonClass =
    "surface-chip inline-flex shrink-0 items-center px-3.5 py-2 text-xs sm:px-4 sm:text-sm";

  return (
    <div className="mx-auto flex max-w-7xl flex-col gap-4 px-4 py-4 sm:gap-6 sm:px-6 sm:py-6">
      <section className="surface-card p-4 sm:p-7">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div className="space-y-1.5 sm:space-y-2">
            <span className="inline-flex rounded-full border border-[#22C55E]/20 bg-[#22C55E]/10 px-3 py-1 text-xs font-medium text-[#15803D] sm:px-4 sm:py-2 sm:text-sm dark:text-[#4ADE80]">
              Painel financeiro
            </span>
            <h1 className="text-2xl font-semibold tracking-tight text-[#0F172A] sm:text-3xl dark:text-white">
              Olá!
            </h1>
            <p className="hidden max-w-2xl text-sm leading-6 text-[#64748B] sm:block dark:text-[#94A3BB]">
              Visualize seu saldo, acompanhe entradas e despesas e registre
              novos lançamentos com mais clareza.
            </p>
          </div>
          <ul className="flex items-center gap-2 overflow-x-auto pb-1 sm:flex-wrap sm:overflow-visible sm:pb-0">
            <li className="shrink-0">
              <button className={filterButtonClass} onClick={lastYearFilter}>
                Último ano
              </button>
            </li>
            <li className="shrink-0">
              <button className={filterButtonClass} onClick={lastMonthSelected}>
                Último mês
              </button>
            </li>
            <li className="shrink-0">
              <button className={filterButtonClass} onClick={thisMonthSelected}>
                Este mês
              </button>
            </li>
            <Period
              onMonthChange={handleMonthChange}
              selectedMonth={selectedMonth}
            />
          </ul>
        </div>
      </section>
      <section className="grid h-full grid-cols-2 gap-3 sm:gap-4 md:grid-cols-2 xl:grid-cols-4">
        {loading ? (
          <ValuesLoadings />
        ) : (
          <div className="surface-card flex flex-col justify-between gap-2.5 p-4 sm:p-6">
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-[0.18em] text-[#94A3BB] sm:text-xs sm:tracking-[0.22em]">
                Saldo
              </p>
              <h2 className="mt-1.5 truncate text-lg font-semibold text-[#0F172A] sm:mt-3 sm:text-3xl dark:text-white">
                {formatCurrency(balance)}
              </h2>
            </div>
            <div className="flex w-fit items-center rounded-full border border-border/60 px-2.5 py-1 text-xs font-semibold text-[#334155] sm:px-3 sm:py-2 sm:text-sm dark:text-[#E2E8F0]">
              {differenceInPorcentage() > 0 ? (
                <IoIosArrowRoundUp className="text-base text-[#22C55E] sm:text-lg" />
              ) : (
                <IoIosArrowRoundDown className="text-base text-rose-500 sm:text-lg" />
              )}
              {differenceInPorcentage().toFixed(2)}%
            </div>
          </div>
        )}
        {loading ? (
          <ValuesLoadings />
        ) : (
          <div className="surface-card flex flex-col justify-between gap-2.5 p-4 sm:gap-5 sm:p-6">
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-[0.18em] text-[#94A3BB] sm:text-xs sm:tracking-[0.22em]">
                Entradas
              </p>
              <h2 className="mt-1.5 truncate text-lg font-semibold text-[#16A34A] sm:mt-3 sm:text-3xl dark:text-[#4ADE80]">
                {formatCurrency(income)}
              </h2>
            </div>
            <div className="flex w-fit items-center rounded-full border border-border/60 px-2.5 py-1 text-xs font-semibold text-[#334155] sm:px-3 sm:py-2 sm:text-sm dark:text-[#E2E8F0]">
              {differenceInPorcentageIncome() > 0 ? (
                <IoIosArrowRoundUp className="text-base text-[#22C55E] sm:text-lg" />
              ) : (
                <IoIosArrowRoundDown className="text-base text-rose-500 sm:text-lg" />
              )}
              {differenceInPorcentageIncome().toFixed(2)}%
            </div>
          </div>
        )}
        {loading ? (
          <ValuesLoadings />
        ) : (
          <div className="surface-card flex flex-col justify-between gap-2.5 p-4 sm:gap-5 sm:p-6">
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-[0.18em] text-[#94A3BB] sm:text-xs sm:tracking-[0.22em]">
                Despesas
              </p>
              <h2 className="mt-1.5 truncate text-lg font-semibold text-rose-500 sm:mt-3 sm:text-3xl dark:text-rose-300">
                {formatCurrency(expense)}
              </h2>
            </div>
            <div className="flex w-fit items-center rounded-full border border-border/60 px-2.5 py-1 text-xs font-semibold text-[#334155] sm:px-3 sm:py-2 sm:text-sm dark:text-[#E2E8F0]">
              {differenceInPorcentageExpense() < 0 ? (
                <IoIosArrowRoundUp className="text-base text-[#22C55E] sm:text-lg" />
              ) : (
                <IoIosArrowRoundDown className="text-base text-rose-500 sm:text-lg" />
              )}
              {differenceInPorcentageExpense().toFixed(2)}%
            </div>
          </div>
        )}
        {loading ? (
          <ValuesLoadings />
        ) : (
          <div className="surface-card flex flex-col justify-between gap-2.5 p-4 sm:gap-5 sm:p-6">
            <div className="min-w-0">
              <p className="text-[11px] uppercase tracking-[0.18em] text-[#94A3BB] sm:text-xs sm:tracking-[0.22em]">
                Contas a Pagar
              </p>
              <h2 className="mt-1.5 truncate text-lg font-semibold text-amber-600 sm:mt-3 sm:text-3xl dark:text-amber-400">
                {formatCurrency(calculatePendingBills())}
              </h2>
            </div>
            <div className="flex w-fit items-center rounded-full border border-border/60 px-2.5 py-1 text-xs font-semibold text-[#334155] sm:px-3 sm:py-2 sm:text-sm dark:text-[#E2E8F0]">
              {differenceInPorcentagePendingBills() > 0 ? (
                <IoIosArrowRoundUp className="text-base text-rose-500 sm:text-lg" />
              ) : (
                <IoIosArrowRoundDown className="text-base text-[#22C55E] sm:text-lg" />
              )}
              {differenceInPorcentagePendingBills().toFixed(2)}%
            </div>
          </div>
        )}

        <Dialog open={isIncomeDialogOpen} onOpenChange={setIsIncomeDialogOpen}>
          <DialogTrigger asChild>
            <button
              type="button"
              className="surface-card flex w-full cursor-pointer items-center gap-3 p-3.5 text-left transition-all hover:scale-[1.01] hover:border-[#22C55E]/30 active:scale-[0.98] sm:gap-4 sm:p-6 md:col-span-1 xl:col-span-1"
            >
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#22C55E]/12 text-[#16A34A] sm:h-14 sm:w-14 dark:bg-[#22C55E]/18 dark:text-[#4ADE80]">
                <FiPlusCircle className="text-xl sm:text-2xl" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-[#0F172A] sm:text-base dark:text-white">
                  Adicionar receita
                </p>
                <p className="hidden text-sm text-[#64748B] sm:block dark:text-[#94A3BB]">
                  Cadastre uma entrada manualmente.
                </p>
              </div>
            </button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-106">
            <DialogHeader>
              <DialogTitle>Adicionar nova receita</DialogTitle>
            </DialogHeader>
            <div className="grid gap-4 py-4">
              <Input
                type="text"
                placeholder="Descrição"
                value={text}
                onChange={handleTextChange}
              />
              <Input
                type="number"
                placeholder="Valor"
                value={price || ""}
                onChange={handlePriceChange}
              />
              <Input
                type="date"
                placeholder="Data"
                value={date}
                onChange={handleDateChange}
              />
              <Select value={category} onValueChange={handleCategoryChange}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Selecione uma categoria" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectLabel>Categorias</SelectLabel>
                    {INCOME_CATEGORIES.map(({ value, label }) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
            </div>
            <DialogFooter>
              <Button
                onClick={() => handleAddNewItem(true)}
                type="button"
                disabled={!text || !price || !category || !date}
                className="w-full sm:w-auto"
              >
                <span>Criar lançamento</span>
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <Dialog
          open={isExpenseDialogOpen}
          onOpenChange={setIsExpenseDialogOpen}
        >
          <DialogTrigger asChild>
            <button
              type="button"
              className="surface-card flex w-full cursor-pointer items-center gap-3 p-3.5 text-left transition-all hover:scale-[1.01] hover:border-rose-400/30 active:scale-[0.98] sm:gap-4 sm:p-6 md:col-span-1 xl:col-span-1"
            >
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-rose-500/12 text-rose-500 sm:h-14 sm:w-14 dark:bg-rose-500/18 dark:text-rose-300">
                <FiMinusCircle className="text-xl sm:text-2xl" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-[#0F172A] sm:text-base dark:text-white">
                  Adicionar despesa
                </p>
                <p className="hidden text-sm text-[#64748B] sm:block dark:text-[#94A3BB]">
                  Cadastre uma saída manualmente.
                </p>
              </div>
            </button>
          </DialogTrigger>
          <DialogContent className="sm:max-w-106">
            <DialogHeader>
              <DialogTitle>Adicionar nova despesa</DialogTitle>
            </DialogHeader>
            <div className="grid gap-4 py-4">
              <Input
                type="text"
                placeholder="Descrição"
                value={text}
                onChange={handleTextChange}
              />
              <Input
                type="number"
                placeholder="Valor"
                value={price || ""}
                onChange={handlePriceChange}
              />
              <Input
                type="date"
                placeholder="Data"
                value={date}
                onChange={handleDateChange}
              />
              <Select value={category} onValueChange={handleCategoryChange}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Selecione uma categoria" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectLabel>Categorias</SelectLabel>
                    {EXPENSE_CATEGORIES.map(({ value, label }) => (
                      <SelectItem key={value} value={value}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </SelectContent>
              </Select>
              <Select value={paymentMethod} onValueChange={setPaymentMethod}>
                <SelectTrigger className="w-full">
                  <SelectValue placeholder="Método de pagamento" />
                </SelectTrigger>
                <SelectContent>
                  <SelectGroup>
                    <SelectLabel>Método de pagamento</SelectLabel>
                    <SelectItem value="cash">Dinheiro</SelectItem>
                    <SelectItem value="pix">Pix</SelectItem>
                    <SelectItem value="debit">Cartão de Débito</SelectItem>
                    <SelectItem value="credit_card">
                      Cartão de Crédito
                    </SelectItem>
                  </SelectGroup>
                </SelectContent>
              </Select>
              {paymentMethod === "credit_card" && (
                <Select
                  value={selectedCreditCard}
                  onValueChange={setSelectedCreditCard}
                >
                  <SelectTrigger className="w-full">
                    <SelectValue placeholder="Selecione o cartão" />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectGroup>
                      <SelectLabel>Cartões adicionados</SelectLabel>
                      {userCreditCards.length > 0 ? (
                        userCreditCards.map(([bankKey, bank]) => (
                          <SelectItem key={bankKey} value={bank.name}>
                            {bank.name}
                          </SelectItem>
                        ))
                      ) : (
                        <SelectItem value="__none__" disabled>
                          Nenhum cartão adicionado
                        </SelectItem>
                      )}
                    </SelectGroup>
                  </SelectContent>
                </Select>
              )}
            </div>
            <DialogFooter>
              <Button
                onClick={() => handleAddNewItem(false)}
                type="button"
                disabled={
                  !text ||
                  !price ||
                  !category ||
                  !date ||
                  !paymentMethod ||
                  (paymentMethod === "credit_card" && !selectedCreditCard)
                }
                className="w-full sm:w-auto"
              >
                <span>Criar lançamento</span>
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <a
          href={`https://wa.me/${process.env.NEXT_PUBLIC_WHATSAPP_BOT_NUMBER || "5538991245175"}`}
          target="_blank"
          rel="noopener noreferrer"
          className="surface-card col-span-2 flex items-center gap-3.5 p-4 transition-all hover:scale-[1.01] hover:border-[#22C55E]/30 active:scale-[0.99] sm:gap-4 sm:p-6 md:col-span-2 xl:col-span-2"
        >
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-[#22C55E]/12 text-[#16A34A] sm:h-14 sm:w-14 dark:bg-[#22C55E]/18 dark:text-[#4ADE80]">
            <FaWhatsapp className="text-xl sm:text-2xl" />
          </div>
          <div className="min-w-0">
            <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-[#0F172A] sm:text-base dark:text-white">
              Teste o nosso Bot do WhatsApp
              <span className="inline-flex rounded-full bg-[#22C55E]/10 px-2 py-0.5 text-xs font-semibold text-[#16A34A] animate-pulse dark:text-[#4ADE80]">
                Novo
              </span>
            </p>
            <p className="text-xs text-[#64748B] sm:text-sm dark:text-[#94A3BB]">
              Cadastre transações enviando uma mensagem ou áudio.
            </p>
          </div>
        </a>
      </section>
      <div className="flex flex-col gap-4 sm:gap-6 xl:flex-row xl:items-stretch">
        <section className="surface-card order-2 w-full p-5 sm:p-6 xl:order-1 xl:max-w-105">
          <p className="text-lg font-semibold text-[#0F172A] dark:text-white">
            Despesas por categoria
          </p>
          <p className="mt-1 text-sm text-[#64748B] dark:text-[#94A3BB]">
            Entenda rapidamente a distribuição das saídas.
          </p>
          <div className="mx-auto mt-6 flex items-center justify-center max-md:max-w-82">
            {loading ? (
              <AiOutlineLoading3Quarters className="h-24 w-24 animate-spin p-6 text-[#22C55E]" />
            ) : (
              <DonutChart results={results} />
            )}
          </div>
          <div className="mt-4">
            {loading ? (
              <Skeleton className="h-28 w-full" />
            ) : (
              <GraphicListItem results={results} />
            )}
          </div>
        </section>
        <div className="order-1 w-full xl:order-2 xl:relative xl:flex-1">
          <section className="surface-card-strong flex w-full flex-col overflow-hidden xl:absolute xl:inset-0">
            <header className="border-b soft-divider px-4 py-4 sm:px-6 sm:py-5">
              <h4 className="text-lg font-semibold text-[#0F172A] sm:text-xl dark:text-white">
                Últimas transações
              </h4>
              <p className="text-xs text-[#64748B] sm:text-sm dark:text-[#94A3BB]">
                Acompanhe seus lançamentos recentes com leitura mais limpa.
              </p>
            </header>
            <main className="flex min-h-0 flex-1 flex-col">
              <TransactionHeader />
              <div className="max-h-112 min-h-0 flex-1 overflow-auto xl:max-h-none">
                <ul className="divide-y divide-border/40">
                  {filterItems.map((item) =>
                    loading ? (
                      <TransactionsLoadings key={item.id} />
                    ) : (
                      <TransactionItem
                        key={item.id}
                        item={item}
                        onDelete={handleDeleteItem}
                      />
                    ),
                  )}
                </ul>
              </div>
            </main>
          </section>
        </div>
      </div>
    </div>
  );
};
