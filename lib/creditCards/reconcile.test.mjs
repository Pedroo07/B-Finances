import test from "node:test";
import assert from "node:assert/strict";
import {
  getCardPaidPeriodKeys,
  getTransactionInvoicePeriodKey,
} from "./billing.ts";
import {
  reconcilePaidInvoiceTransactionsForCard,
  getSettledPaidPeriodKeys,
} from "./reconcile.ts";

test("reconcilia transações roladas de período anterior já pago quando pagamento da fatura de R$ 580 não as marcou", () => {
  // Cenário real relatado pelo usuário:
  // Outubro (2026-10) já estava pago. Data de vencimento/fechamento foi prolongada (closingDay: 24, dueDay: 1).
  // Novembro (2026-11) foi pago por R$ 580,00: R$ 307,10 marcados + R$ 272,90 de outubro sem marcação.
  // Dezembro (2026-12) deve ter apenas R$ 174,69, e não R$ 447,59!
  const card = {
    id: "nubank",
    bankKey: "nubank",
    closingDay: 24,
    dueDay: 1,
    invoices: {
      "2026-10": {
        amountPaid: 200,
        paidAt: "2026-11-01",
        transactionId: "pay-oct",
      },
      "2026-11": {
        amountPaid: 580,
        paidAt: "2026-12-01",
        transactionId: "pay-nov",
      },
    },
  };

  const transactions = [
    {
      id: "oct-1",
      description: "Compra out paga",
      category: "foods",
      date: "2026-10-05",
      amount: -200,
      card: "Nubank",
      invoicePaid: true,
      invoicePeriodKey: "2026-10",
      invoicePaidAt: "2026-11-01",
      invoicePaymentTransactionId: "pay-oct",
    },
    // Duas transações de outubro que rolaram para 2026-11 após prolongamento do vencimento,
    // mas markCardTransactionsAsPaid não marcou por não passar paidPeriodKeys
    {
      id: "rolled-1",
      description: "Mercado out",
      category: "foods",
      date: "2026-10-15",
      amount: -150,
      card: "Nubank",
    },
    {
      id: "rolled-2",
      description: "Farmácia out",
      category: "health",
      date: "2026-10-20",
      amount: -122.9,
      card: "Nubank",
    },
    // Transações de novembro já marcadas em 2026-11
    {
      id: "nov-1",
      description: "Supermercado nov",
      category: "foods",
      date: "2026-11-10",
      amount: -307.1,
      card: "Nubank",
      invoicePaid: true,
      invoicePeriodKey: "2026-11",
      invoicePaidAt: "2026-12-01",
      invoicePaymentTransactionId: "pay-nov",
    },
    // Compras atuais de dezembro (fatura 2026-12)
    {
      id: "dec-1",
      description: "Café dez",
      category: "foods",
      date: "2026-11-26",
      amount: -74.69,
      card: "Nubank",
    },
    {
      id: "dec-2",
      description: "Uber dez",
      category: "transport",
      date: "2026-12-02",
      amount: -100,
      card: "Nubank",
    },
  ];

  const { updates, transactions: reconciled } =
    reconcilePaidInvoiceTransactionsForCard(card, transactions);

  assert.deepEqual(
    updates.map((u) => ({ id: u.id, period: u.invoicePeriodKey })),
    [
      { id: "rolled-1", period: "2026-11" },
      { id: "rolled-2", period: "2026-11" },
    ],
  );

  const paidKeys = getCardPaidPeriodKeys(card.invoices, reconciled);
  const decTotal = reconciled
    .filter(
      (tx) =>
        getTransactionInvoicePeriodKey(tx, card.closingDay, card.dueDay, paidKeys) ===
        "2026-12",
    )
    .reduce((sum, tx) => sum + Math.abs(tx.amount), 0);

  assert.equal(Math.round(decTotal * 100) / 100, 174.69);
});

test("reconcilia fatura paga sem nenhuma transação marcada (ex: pagamento via WhatsApp ou legado)", () => {
  const card = {
    id: "nubank",
    bankKey: "nubank",
    closingDay: 10,
    dueDay: 17,
    invoices: {
      "2026-11": {
        amountPaid: 580,
        paidAt: "2026-11-17",
        transactionId: "pay-wpp",
      },
    },
  };

  const transactions = [
    {
      id: "tx-1",
      description: "Compra 1",
      category: "foods",
      date: "2026-10-15",
      amount: -280,
      card: "Nubank",
    },
    {
      id: "tx-2",
      description: "Compra 2",
      category: "foods",
      date: "2026-11-05",
      amount: -300,
      card: "Nubank",
    },
    {
      id: "tx-3",
      description: "Compra atual",
      category: "foods",
      date: "2026-11-12",
      amount: -174.69,
      card: "Nubank",
    },
  ];

  const { updates, transactions: reconciled } =
    reconcilePaidInvoiceTransactionsForCard(card, transactions);

  assert.deepEqual(
    updates.map((u) => u.id),
    ["tx-1", "tx-2"],
  );
  assert.equal(reconciled.find((t) => t.id === "tx-3")?.invoicePaid, undefined);
});

test("não marca transação posterior ao pagamento antecipado nem pagamento parcial legado sem rolagem", () => {
  const card = {
    id: "nubank",
    bankKey: "nubank",
    closingDay: 24,
    dueDay: 1,
    invoices: {
      "2026-11": {
        amountPaid: 300,
        paidAt: "2026-11-15",
        transactionId: "pay-early",
      },
    },
  };

  const transactions = [
    {
      id: "before-1",
      description: "Antes",
      category: "foods",
      date: "2026-11-10",
      amount: -300,
      card: "Nubank",
    },
    {
      id: "after-1",
      description: "Depois do pagamento",
      category: "foods",
      date: "2026-11-20",
      amount: -50,
      card: "Nubank",
    },
  ];

  const { updates } = reconcilePaidInvoiceTransactionsForCard(card, transactions);
  assert.deepEqual(
    updates.map((u) => u.id),
    ["before-1"],
  );

  // Pagamento parcial legado (40 de 150) sem rolledOver não marca nem considera quitado
  const legacyCard = {
    id: "nubank",
    bankKey: "nubank",
    closingDay: 10,
    dueDay: 20,
    invoices: {
      "2026-08": {
        amountPaid: 40,
        paidAt: "2026-08-01",
        transactionId: "partial-aug",
      },
    },
  };
  const legacyTxs = [
    {
      id: "c1",
      description: "Mercado",
      category: "foods",
      date: "2026-07-11",
      amount: -100,
      card: "Nubank",
    },
    {
      id: "c2",
      description: "Faculdade",
      category: "fixes",
      date: "2026-07-15",
      amount: -50,
      card: "Nubank",
    },
  ];
  const legacyRes = reconcilePaidInvoiceTransactionsForCard(legacyCard, legacyTxs);
  assert.equal(legacyRes.updates.length, 0);
  const settled = getSettledPaidPeriodKeys(legacyCard, legacyTxs);
  assert.equal(settled.has("2026-08"), false);
});

test("reconcilia quando pagamento parcial moderno tem rolledOver e carryIn na fatura seguinte", () => {
  const card = {
    id: "nubank",
    bankKey: "nubank",
    closingDay: 10,
    dueDay: 20,
    invoices: {
      "2026-10": {
        amountPaid: 200,
        paidAt: "2026-10-20",
        transactionId: "p1",
        payments: [
          {
            id: "p1",
            amount: 200,
            paidAt: "2026-10-20",
            transactionId: "p1",
            rolledOver: 100,
            interest: 10,
          },
        ],
      },
      "2026-11": {
        amountPaid: 580,
        paidAt: "2026-11-20",
        transactionId: "p2",
      },
    },
  };

  const transactions = [
    {
      id: "oct-1",
      description: "Out",
      category: "foods",
      date: "2026-10-01",
      amount: -300,
      card: "Nubank",
    },
    {
      id: "nov-1",
      description: "Nov",
      category: "foods",
      date: "2026-11-01",
      amount: -470,
      card: "Nubank",
    },
    {
      id: "dec-1",
      description: "Dez",
      category: "foods",
      date: "2026-11-15",
      amount: -174.69,
      card: "Nubank",
    },
  ];

  const { updates } = reconcilePaidInvoiceTransactionsForCard(card, transactions);
  assert.deepEqual(
    updates.map((u) => ({ id: u.id, period: u.invoicePeriodKey })),
    [
      { id: "oct-1", period: "2026-10" },
      { id: "nov-1", period: "2026-11" },
    ],
  );
});
