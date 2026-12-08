import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DELETE_FIELD = Symbol("deleteField");
const db = {};
const auth = { currentUser: { uid: "user-1" } };

const firestoreState = {
  documents: new Map(),
};
let generatedDocumentCount = 0;

function clone(value) {
  return structuredClone(value);
}

function resetDocuments(entries) {
  firestoreState.documents = new Map(
    entries.map(([path, value]) => [path, clone(value)]),
  );
  generatedDocumentCount = 0;
}

function documentReference(parent, path, id) {
  const fullPath =
    parent?.kind === "collection"
      ? `${parent.path}/${path ?? `auto-${++generatedDocumentCount}`}`
      : id === undefined
        ? path
        : `${path}/${id}`;

  return {
    kind: "document",
    path: fullPath,
    id: fullPath.split("/").at(-1),
  };
}

function applyUpdate(reference, values) {
  const current = firestoreState.documents.get(reference.path);
  if (!current) throw new Error(`Document not found: ${reference.path}`);

  for (const [fieldPath, value] of Object.entries(values)) {
    if (value === DELETE_FIELD) {
      delete current[fieldPath];
    } else {
      current[fieldPath] = clone(value);
    }
  }
}

const firestoreApi = {
  collection(_database, path) {
    return { kind: "collection", path };
  },
  doc: documentReference,
  deleteField() {
    return DELETE_FIELD;
  },
  async getDoc(reference) {
    const value = firestoreState.documents.get(reference.path);
    return {
      id: reference.id,
      exists: () => value !== undefined,
      data: () => clone(value),
    };
  },
  async getDocs(reference) {
    const collectionReference =
      reference.kind === "query" ? reference.collection : reference;
    const constraints = reference.kind === "query" ? reference.constraints : [];
    const prefix = `${collectionReference.path}/`;
    const docs = [...firestoreState.documents.entries()]
      .filter(([path]) => {
        const childPath = path.slice(prefix.length);
        return path.startsWith(prefix) && !childPath.includes("/");
      })
      .filter(([, value]) =>
        constraints.every(
          (constraint) =>
            constraint.operator === "==" &&
            value[constraint.field] === constraint.value,
        ),
      )
      .map(([path, value]) => ({
        id: path.split("/").at(-1),
        ref: { kind: "document", path, id: path.split("/").at(-1) },
        data: () => clone(value),
      }));

    return {
      docs,
      empty: docs.length === 0,
    };
  },
  query(reference, ...constraints) {
    return { kind: "query", collection: reference, constraints };
  },
  where(field, operator, value) {
    return { field, operator, value };
  },
  writeBatch() {
    const operations = [];
    return {
      update(reference, values) {
        operations.push({ reference, values });
      },
      async commit() {
        for (const op of operations) {
          applyUpdate(op.reference, op.values);
        }
      },
    };
  },
};

globalThis.__cardTxAuth = auth;
globalThis.__cardTxDb = db;
globalThis.__cardTxFirestoreApi = firestoreApi;

const dataModule = (source) =>
  `data:text/javascript,${encodeURIComponent(source)}`;

const authStub = dataModule(`
  export function getAuth() {
    return globalThis.__cardTxAuth;
  }
`);
const firebaseStub = dataModule(`
  export const db = globalThis.__cardTxDb;
`);
const firestoreStub = dataModule(`
  const api = globalThis.__cardTxFirestoreApi;
  export const collection = (...args) => api.collection(...args);
  export const doc = (...args) => api.doc(...args);
  export const addDoc = async () => { throw new Error("not implemented"); };
  export const deleteDoc = async () => { throw new Error("not implemented"); };
  export const deleteField = (...args) => api.deleteField(...args);
  export const getDoc = (...args) => api.getDoc(...args);
  export const getDocs = (...args) => api.getDocs(...args);
  export const query = (...args) => api.query(...args);
  export const where = (...args) => api.where(...args);
  export const writeBatch = (...args) => api.writeBatch(...args);
`);
const emptyTypes = dataModule(`
  export const CardTransaction = undefined;
  export const UserCreditCard = undefined;
`);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "firebase/auth") return { url: authStub, shortCircuit: true };
    if (specifier === "firebase/firestore") return { url: firestoreStub, shortCircuit: true };
    if (specifier === "../firebase") return { url: firebaseStub, shortCircuit: true };
    if (
      specifier === "../entities/cardTransaction" ||
      specifier === "../entities/userCreditCard"
    ) {
      return { url: emptyTypes, shortCircuit: true };
    }
    const relative = specifier.startsWith("./") || specifier.startsWith("../");
    if (relative && !/\.[a-z]+$/i.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  markCardTransactionsAsPaid,
  unmarkCardTransactionsAsPaid,
  reconcilePaidCardTransactions,
} = await import("./cardTransactions.ts");

const txPath = (id) => `users/user-1/cardTransactions/${id}`;
const cardPath = (id) => `users/user-1/creditCards/${id}`;

test("markCardTransactionsAsPaid marca transações roladas de período anterior já pago", async () => {
  resetDocuments([
    [
      cardPath("nubank"),
      {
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
      },
    ],
    [
      txPath("oct-paid"),
      {
        description: "Outubro pago",
        category: "foods",
        date: "2026-10-05",
        amount: -200,
        card: "Nubank",
        invoicePaid: true,
        invoicePeriodKey: "2026-10",
      },
    ],
    [
      txPath("oct-rolled"),
      {
        description: "Outubro rolado para novembro",
        category: "foods",
        date: "2026-10-15",
        amount: -272.9,
        card: "Nubank",
      },
    ],
    [
      txPath("nov-item"),
      {
        description: "Novembro",
        category: "foods",
        date: "2026-11-10",
        amount: -307.1,
        card: "Nubank",
      },
    ],
    [
      txPath("dec-item"),
      {
        description: "Dezembro aberto",
        category: "foods",
        date: "2026-12-02",
        amount: -174.69,
        card: "Nubank",
      },
    ],
  ]);

  const markedIds = await markCardTransactionsAsPaid({
    bankKey: "nubank",
    periodKey: "2026-11",
    paymentTransactionId: "pay-nov",
    paidAt: "2026-12-01",
    closingDay: 24,
    dueDay: 1,
    periodLabel: "Fatura 2026-11",
  });

  assert.deepEqual(markedIds.sort(), ["nov-item", "oct-rolled"]);
  assert.equal(firestoreState.documents.get(txPath("oct-rolled")).invoicePaid, true);
  assert.equal(firestoreState.documents.get(txPath("oct-rolled")).invoicePeriodKey, "2026-11");
  assert.equal(firestoreState.documents.get(txPath("dec-item")).invoicePaid, undefined);
  assert.equal(firestoreState.documents.get(txPath("oct-paid")).invoicePeriodKey, "2026-10");

  // Desfazer pagamento remove invoicePaid e invoicePeriodKey das transações da fatura
  await unmarkCardTransactionsAsPaid("pay-nov");
  assert.equal(firestoreState.documents.get(txPath("oct-rolled")).invoicePaid, undefined);
  assert.equal(firestoreState.documents.get(txPath("oct-rolled")).invoicePeriodKey, undefined);
});

test("reconcilePaidCardTransactions persiste marcações faltantes no Firestore", async () => {
  const card = {
    id: "nubank",
    bankKey: "nubank",
    closingDay: 24,
    dueDay: 1,
    invoices: {
      "2026-10": { amountPaid: 200, paidAt: "2026-11-01", transactionId: "pay-oct" },
      "2026-11": { amountPaid: 580, paidAt: "2026-12-01", transactionId: "pay-nov" },
    },
  };
  const transactions = [
    {
      id: "oct-rolled",
      description: "Outubro rolado",
      category: "foods",
      date: "2026-10-15",
      amount: -272.9,
      card: "Nubank",
    },
    {
      id: "nov-1",
      description: "Novembro",
      category: "foods",
      date: "2026-11-10",
      amount: -307.1,
      card: "Nubank",
      invoicePaid: true,
      invoicePeriodKey: "2026-11",
    },
    {
      id: "dec-1",
      description: "Dezembro",
      category: "foods",
      date: "2026-12-02",
      amount: -174.69,
      card: "Nubank",
    },
  ];

  resetDocuments([
    [cardPath("nubank"), card],
    ...transactions.map((t) => [txPath(t.id), { ...t }]),
  ]);

  const reconciled = await reconcilePaidCardTransactions([card], transactions);
  assert.equal(reconciled.find((t) => t.id === "oct-rolled")?.invoicePaid, true);
  assert.equal(reconciled.find((t) => t.id === "oct-rolled")?.invoicePeriodKey, "2026-11");
  assert.equal(firestoreState.documents.get(txPath("oct-rolled")).invoicePaid, true);
  assert.equal(firestoreState.documents.get(txPath("oct-rolled")).invoicePeriodKey, "2026-11");
  assert.equal(firestoreState.documents.get(txPath("dec-1")).invoicePaid, undefined);
});
