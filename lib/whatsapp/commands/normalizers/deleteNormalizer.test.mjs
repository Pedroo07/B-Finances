import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const path = resolve(process.cwd(), `${specifier.slice(2)}.ts`);
      return nextResolve(pathToFileURL(path).href, context);
    }
    const relative = specifier.startsWith("./") || specifier.startsWith("../");
    if (relative && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const { normalizeCommandDelete } = await import("./deleteNormalizer.ts");
const { normalizeCommandScope } = await import("./scopeNormalizer.ts");
const { normalizeCommandPeriod } = await import("./periodNormalizer.ts");
const { normalizeCommandFilters } = await import("./filterNormalizer.ts");

const currentDate = new Date(2026, 10, 16);

function runDeletePipeline(messageText, modelCommand = {}) {
  const base = {
    action: "delete",
    resource: "transaction",
    confidence: 0.9,
    ...modelCommand,
  };
  let cmd = normalizeCommandDelete(messageText, base);
  cmd = normalizeCommandPeriod(messageText, cmd, currentDate);
  cmd = normalizeCommandScope(messageText, cmd, currentDate);
  cmd = normalizeCommandFilters(messageText, cmd, currentDate);
  return cmd;
}

test("excluir despesa sem criterio mantem filtros vazios para pedir pista", () => {
  const cmd = runDeletePipeline("excluir despesa");
  assert.equal(cmd.action, "delete");
  assert.equal(cmd.transactionType, "expense");
  assert.equal(cmd.filters?.description ?? null, null);
  assert.equal(cmd.filters?.amount ?? null, null);
  assert.equal(cmd.update?.reference ?? null, null);
  assert.equal(cmd.scope?.includeCardTransactions, true);
});

test("excluir a despesa mae me mandou um preserva descricao e ignora palavra despesa", () => {
  const cmd = runDeletePipeline("excluir a despesa mãe me mandou um");
  assert.equal(cmd.action, "delete");
  assert.equal(cmd.transactionType, "expense");
  assert.equal(cmd.filters?.description, "mae me mandou um");
});

test("excluir a ultima transacao e apaga o ultimo gasto usam reference latest sem lixo de descricao", () => {
  const latestAll = runDeletePipeline("excluir a última transação", {
    filters: { description: "última transação" },
  });
  assert.equal(latestAll.update?.reference, "latest");
  assert.equal(latestAll.transactionType, "all");
  assert.equal(latestAll.filters?.description ?? null, null);
  assert.equal(latestAll.filters?.limit, 1);

  const latestExpense = runDeletePipeline("apaga o último gasto");
  assert.equal(latestExpense.update?.reference, "latest");
  assert.equal(latestExpense.transactionType, "expense");
  assert.equal(latestExpense.filters?.description ?? null, null);
});

test("apaga essa e desfaz usam reference recent", () => {
  for (const msg of ["apaga essa", "exclui isso", "desfaz"]) {
    const cmd = runDeletePipeline(msg);
    assert.equal(cmd.update?.reference, "recent", msg);
    assert.equal(cmd.filters?.description ?? null, null, msg);
  }
});

test("extrai valor exato em pedidos de exclusao por valor", () => {
  const cmd = runDeletePipeline("excluir gasto de 200 reais");
  assert.equal(cmd.transactionType, "expense");
  assert.equal(cmd.filters?.amount, 200);
  assert.equal(cmd.filters?.description ?? null, null);

  const cardDelete = runDeletePipeline("apaga a compra de 45 no nubank");
  assert.equal(cardDelete.filters?.amount, 45);
  assert.equal(cardDelete.scope?.cardName, "Nubank");
  assert.equal(cardDelete.scope?.includeCardTransactions, true);
});
