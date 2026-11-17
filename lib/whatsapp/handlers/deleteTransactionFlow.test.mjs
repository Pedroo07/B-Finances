import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const state = {
  normalTransactions: [],
  cardTransactions: [],
  deletedNormalIds: [],
  deletedCardIds: [],
};
globalThis.__deleteFlowTestState = state;

const dataModule = (source) =>
  `data:text/javascript,${encodeURIComponent(source)}`;

const stubs = new Map([
  [
    "@/lib/services/admin/transactionsAdmin",
    dataModule(`
    const state = globalThis.__deleteFlowTestState;
    export async function getTransactions() { return state.normalTransactions; }
    export async function createTransaction() { throw new Error("unused"); }
    export async function deleteTransaction(_userId, id) { state.deletedNormalIds.push(id); }
    export async function updateTransaction() { throw new Error("unused"); }
  `),
  ],
  [
    "@/lib/services/admin/cardTransactionsAdmin",
    dataModule(`
    const state = globalThis.__deleteFlowTestState;
    export async function getCardTransactions() { return state.cardTransactions; }
    export async function createCardTransaction() { throw new Error("unused"); }
    export async function createCardInstallmentTransactions() { throw new Error("unused"); }
    export async function deleteCardTransaction(_userId, id) { state.deletedCardIds.push(id); }
    export async function updateCardTransaction() { throw new Error("unused"); }
  `),
  ],
  [
    "@/lib/services/admin/billAccountsAdmin",
    dataModule(`
    export async function getPendingBills() { return []; }
    export async function getUpcomingBills() { return []; }
  `),
  ],
  [
    "@/lib/services/admin/userCreditCardsAdmin",
    dataModule(`
    export async function getOpenCardInvoices() { return []; }
    export async function getCurrentCardInvoiceTransactions() { return null; }
    export async function getAllCardInvoices() { return []; }
    export async function getCardInvoiceSummary() { return null; }
    export async function getUserCreditCards() { return []; }
  `),
  ],
  [
    "@/lib/services/admin/investmentsAdmin",
    dataModule(`
    export async function getInvestments() { return []; }
  `),
  ],
  [
    "@/lib/firebaseAdmin",
    dataModule(`
    export const db = {};
  `),
  ],
  [
    "../handlers/paymentHandler",
    dataModule(`
    export async function handlePaymentDetailed() { throw new Error("unused"); }
  `),
  ],
  [
    "../intents/intentTypes",
    dataModule(`
    export const IntentType = {
      DELETE_CARD_TRANSACTION: "DELETE_CARD_TRANSACTION",
      DELETE_TRANSACTION: "DELETE_TRANSACTION",
      PAY_CARD_INVOICE: "PAY_CARD_INVOICE",
      PAY_BILL: "PAY_BILL",
    };
  `),
  ],
  [
    "../utils/brasiliaDate",
    dataModule(`
    export function getBrasiliaDate() { return new Date(2026, 10, 16, 12, 0, 0); }
    export function formatBrasiliaDate() { return "2026-11-16"; }
  `),
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const stub = stubs.get(specifier);
    if (stub) return { url: stub, shortCircuit: true };
    if (specifier.startsWith("@/")) {
      const path = resolve(process.cwd(), `${specifier.slice(2)}.ts`);
      return nextResolve(pathToFileURL(path).href, context);
    }
    const relative = specifier.startsWith("./") || specifier.startsWith("../");
    const isProjectModule =
      context.parentURL?.includes("/lib/whatsapp/") ||
      context.parentURL?.includes("\\lib\\whatsapp\\");
    if (relative && isProjectModule && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { executeBFinanceCommand } = await import(
  "../commands/commandExecutor.ts"
);
const { normalizeCommandDelete } = await import(
  "../commands/normalizers/deleteNormalizer.ts"
);
const { normalizeCommandScope } = await import(
  "../commands/normalizers/scopeNormalizer.ts"
);
const { handleDeleteTransactionPendingAction, isPendingDeleteTransactionAction } =
  await import("./deleteTransactionHandler.ts");

function resetState() {
  state.normalTransactions = [
    {
      id: "tx-1",
      description: "Uber",
      date: "2026-11-13",
      amount: -35,
      category: "transport",
      type: "expense",
      paymentMethod: "pix",
      createdAt: "2026-11-13T12:00:00.000Z",
    },
    {
      id: "tx-2",
      description: "Mae me mandou um",
      date: "2026-11-14",
      amount: -200,
      category: "other",
      type: "expense",
      paymentMethod: "pix",
      createdAt: "2026-11-14T15:00:00.000Z",
    },
  ];
  state.cardTransactions = [
    {
      id: "card-1",
      description: "Padaria",
      date: "2026-11-15",
      amount: -25,
      category: "foods",
      card: "Nubank",
      createdAt: "2026-11-15T10:00:00.000Z",
    },
  ];
  state.deletedNormalIds = [];
  state.deletedCardIds = [];
}

function buildDeleteCommand(messageText) {
  const base = { action: "delete", resource: "transaction", confidence: 0.9 };
  const cmd = normalizeCommandDelete(messageText, base);
  return normalizeCommandScope(messageText, cmd, new Date(2026, 10, 16));
}

test("excluir despesa sem pista inicia estado pendente de criterios", async () => {
  resetState();
  const result = await executeBFinanceCommand({
    userId: "user-1",
    command: buildDeleteCommand("excluir despesa"),
    messageText: "excluir despesa",
  });

  assert.equal(result.success, true);
  assert.equal(result.kind, "ready_message");
  assert.ok(isPendingDeleteTransactionAction(result.pendingAction));
  assert.equal(result.pendingAction.step, "criteria");
});

test("excluir a despesa mae me mandou um encontra sem acento e pede confirmacao", async () => {
  resetState();
  const result = await executeBFinanceCommand({
    userId: "user-1",
    command: buildDeleteCommand("excluir a despesa mãe me mandou um"),
    messageText: "excluir a despesa mãe me mandou um",
  });

  assert.equal(result.success, true);
  assert.equal(result.kind, "ready_message");
  assert.ok(isPendingDeleteTransactionAction(result.pendingAction));
  assert.equal(result.pendingAction.step, "confirm");
  assert.equal(result.pendingAction.target?.id, "tx-2");

  const confirmed = await handleDeleteTransactionPendingAction(
    "user-1",
    result.pendingAction,
    "pode apagar",
  );
  assert.equal(confirmed.completed, true);
  assert.deepEqual(state.deletedNormalIds, ["tx-2"]);
});

test("excluir a ultima transacao considera transacoes normais e de cartao por createdAt", async () => {
  resetState();
  const result = await executeBFinanceCommand({
    userId: "user-1",
    command: buildDeleteCommand("excluir a última transação"),
    messageText: "excluir a última transação",
  });

  assert.equal(result.success, true);
  assert.equal(result.kind, "ready_message");
  assert.ok(isPendingDeleteTransactionAction(result.pendingAction));
  assert.equal(result.pendingAction.step, "confirm");
  assert.equal(result.pendingAction.target?.id, "card-1");

  const confirmed = await handleDeleteTransactionPendingAction(
    "user-1",
    result.pendingAction,
    "confirmo",
  );
  assert.equal(confirmed.completed, true);
  assert.deepEqual(state.deletedCardIds, ["card-1"]);
});

test("excluir por valor (200 reais) encontra a transacao exata e confirma", async () => {
  resetState();
  const result = await executeBFinanceCommand({
    userId: "user-1",
    command: buildDeleteCommand("200 reais"),
    messageText: "200 reais",
  });

  assert.equal(result.success, true);
  assert.equal(result.kind, "ready_message");
  assert.ok(isPendingDeleteTransactionAction(result.pendingAction));
  assert.equal(result.pendingAction.step, "confirm");
  assert.equal(result.pendingAction.target?.id, "tx-2");
});

test("selecao multipla na exclusao permite escolher por numero ou texto e cancelar", async () => {
  resetState();
  state.normalTransactions.push({
    id: "tx-3",
    description: "Uber Aeroporto",
    date: "2026-11-15",
    amount: -80,
    category: "transport",
    type: "expense",
    paymentMethod: "pix",
    createdAt: "2026-11-15T12:00:00.000Z",
  });

  const result = await executeBFinanceCommand({
    userId: "user-1",
    command: buildDeleteCommand("apaga o uber"),
    messageText: "apaga o uber",
  });

  assert.equal(result.success, true);
  assert.ok(isPendingDeleteTransactionAction(result.pendingAction));
  assert.equal(result.pendingAction.step, "select");
  assert.equal(result.pendingAction.candidates?.length, 2);

  const selected = await handleDeleteTransactionPendingAction(
    "user-1",
    result.pendingAction,
    "aeroporto",
  );
  assert.equal(selected.completed, false);
  assert.equal(selected.pendingAction?.step, "confirm");
  assert.equal(selected.pendingAction?.target?.id, "tx-3");

  const cancelled = await handleDeleteTransactionPendingAction(
    "user-1",
    selected.pendingAction,
    "não",
  );
  assert.equal(cancelled.completed, true);
  assert.deepEqual(state.deletedNormalIds, []);
});
