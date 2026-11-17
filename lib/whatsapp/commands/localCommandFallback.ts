import {
  CREDIT_CARD_BANK_KEYS,
  CREDIT_CARD_CATALOG,
} from "@/lib/creditCards/catalog";
import { parseMoney, MONEY_VALUE_PATTERN } from "../utils/moneyParser";
import {
  resolveClosestOption,
  type TransactionValidationOption,
} from "./normalizers/transactionValidation";
import type { BFinanceCommand, BFinancePaymentMethod } from "./types";

/**
 * Interpretador deterministico usado quando a IA esta indisponivel (timeout,
 * 503, JSON invalido...). Cobre apenas o caso mais comum e seguro: criacao de
 * uma transacao simples, ex. "Corte de cabelo 40 reais no cartao nubank".
 *
 * Consultas, edicoes e exclusoes NUNCA sao tratadas aqui: nesses casos retorna
 * null e o fluxo normal pede para o usuario reformular.
 */

type Span = [number, number];

function normalizeText(value: string): string {
  // NFD + remocao de acentos preserva o tamanho de textos em NFC (padrao do
  // WhatsApp), entao os indices do texto normalizado valem para o original.
  return value
    .normalize("NFC")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const NON_CREATE_HINTS =
  /\b(quanto|quantos|quantas|qnt|qto|qual|quais|liste|listar|lista|mostre|mostrar|mostra|ver|veja|tem|houve|existe|consult\w*|busc\w*|procur\w*|ach\w*|encontr\w*|ultim[oa]s?|resumo|balanco|fatura|faturas|extrato|historico|saldo|relatorio|ranking|grafico|apag\w*|delet\w*|exclu\w*|remov\w*|tir\w*|cancel\w*|desfaz\w*|desfiz|estorn(?:a|ar|e|ou)\w*|edit\w*|alter\w*|mud\w*|troc\w*|corrig\w*|atualiz\w*|pendentes?|invest\w*|resgat\w*|boleto|ajuda)\b|^(?:nao|era|na\s+verdade|foi\s+mal|desculpa|esquece|errad[oa]|quis\s+dizer)\b|\?/;

const INCOME_HINTS =
  /\b(recebi|recebido|recebida|ganhei|entrou|entrada|caiu|salario|freela|freelance|renda|lucro|vendi|vendido|vendida|reembolso|reembolsaram|rendimento|dividendo|comissao|bonus|bonificacao|cache|mesada|pensao|restituicao|cashback)\b|\bme\s+(?:mandou|enviou|transferiu|pagou|depositou|passou|deu|devolveu|repassou|fez\s+(?:um\s+)?pix)\b|\b(?:mandaram|enviaram|transferiram|pagaram|depositaram|devolveram)\b|\b(?:mandou|enviou|transferiu|pagou|depositou|passou|deu|devolveu)\s+(?:um\s+pix\s+)?(?:pra|para)\s+mim\b/;

const CARD_OPTIONS: TransactionValidationOption[] = CREDIT_CARD_BANK_KEYS.map(
  (bankKey) => ({
    value: CREDIT_CARD_CATALOG[bankKey].name,
    label: CREDIT_CARD_CATALOG[bankKey].name,
    aliases: [
      bankKey,
      bankKey.replace(/_/g, " "),
      ...(bankKey === "inter" ? ["iti"] : []),
      ...(bankKey === "mercado_pago" ? ["mercado"] : []),
      ...(bankKey === "c6bank" ? ["c6 bank"] : []),
    ],
  }),
);

type MoneyHit = { value: number; span: Span };

function findAmount(normalized: string): MoneyHit | null {
  const amountPrefix =
    "(?:\\b(?:no\\s+valor\\s+de|pelo\\s+valor\\s+de|valor\\s+de|custou|custando|por|de)\\s+)?";
  const currencyBefore = new RegExp(
    `${amountPrefix}(?:r\\$|rs)\\s*(${MONEY_VALUE_PATTERN})`,
  );
  const currencyAfter = new RegExp(
    `${amountPrefix}(${MONEY_VALUE_PATTERN})\\s*(?:reais|real|conto|contos|pila|pilas)\\b`,
  );

  for (const pattern of [currencyBefore, currencyAfter]) {
    const match = pattern.exec(normalized);
    if (match) {
      const value = parseMoney(match[1]);
      if (value !== null && value > 0) {
        return { value, span: [match.index, match.index + match[0].length] };
      }
    }
  }

  // Sem moeda explicita: so aceita se houver exatamente um numero que nao
  // seja parcelamento ("10x", "10 vezes").
  const numberPattern = new RegExp(
    `(?<![\\d.,a-z])(${MONEY_VALUE_PATTERN})(?![\\d.,]|\\s*x\\b|\\s*(?:vezes|parcelas)\\b)`,
    "g",
  );
  const hits = [...normalized.matchAll(numberPattern)];
  if (hits.length !== 1 || hits[0].index === undefined) return null;
  const value = parseMoney(hits[0][1]);
  if (value === null || value <= 0) return null;
  let start = hits[0].index;
  const prefixMatch =
    /\b(?:no\s+valor\s+de|pelo\s+valor\s+de|valor\s+de|custou|custando|por|de)\s+$/.exec(
      normalized.slice(0, start),
    );
  if (prefixMatch) {
    start = prefixMatch.index;
  }
  return {
    value,
    span: [start, hits[0].index + hits[0][0].length],
  };
}

type PaymentHit = {
  paymentMethod: BFinancePaymentMethod | null;
  cardName: string | null;
  spans: Span[];
};

const PAYMENT_VERB_PREFIX =
  "(?:(?:\\be\\s+)?(?:\\bme\\s+)?\\b(?:recebi|recebido|recebida|recebendo|recebeu|paguei|pago|pagando|pagou|passei|passado|passou|caiu|feito|fiz|fez|mandei|mandou|enviei|enviou|transferi|transferiu|depositei|depositou|devolveu|deu)\\s+)?";

function findCardByName(normalized: string): PaymentHit | null {
  // Nome do banco sem a palavra "cartao" ("40 reais no nubank"). Exige uma
  // preposicao antes para nao confundir "caixa de som" com o cartao Caixa.
  for (const option of CARD_OPTIONS) {
    for (const name of [option.label, ...(option.aliases ?? [])]) {
      const phrase = escapeRegExp(normalizeText(name)).replace(/\s+/g, "\\s+");
      const match = new RegExp(
        `${PAYMENT_VERB_PREFIX}\\b(?:no|na|pelo|pela)\\s+${phrase}\\b`,
      ).exec(normalized);
      if (match) {
        return {
          paymentMethod: "credit_card",
          cardName: option.value,
          spans: [[match.index, match.index + match[0].length]],
        };
      }
    }
  }
  return null;
}

function findPayment(normalized: string): PaymentHit {
  const debit = new RegExp(
    `${PAYMENT_VERB_PREFIX}(?:\\b(?:no|na|em|via|pelo|pela)\\s+)?(?:\\b(?:um|uma)\\s+)?(?:\\bcartao\\s+(?:de\\s+)?)?\\bdebito\\b`,
  ).exec(normalized);
  if (debit) {
    return {
      paymentMethod: "debit",
      cardName: null,
      spans: [[debit.index, debit.index + debit[0].length]],
    };
  }

  const pix = new RegExp(
    `${PAYMENT_VERB_PREFIX}(?:\\b(?:no|na|em|via|pelo|pela|por)\\s+)?(?:\\b(?:um|uma)\\s+)?\\bpix\\b`,
  ).exec(normalized);
  if (pix) {
    return {
      paymentMethod: "pix",
      cardName: null,
      spans: [[pix.index, pix.index + pix[0].length]],
    };
  }

  const cash = new RegExp(
    `${PAYMENT_VERB_PREFIX}(?:\\b(?:no|na|em|com)\\s+)?\\b(?:dinheiro|especie)\\b`,
  ).exec(normalized);
  if (cash) {
    return {
      paymentMethod: "cash",
      cardName: null,
      spans: [[cash.index, cash.index + cash[0].length]],
    };
  }

  // "cartao <nome>" com tolerancia a erro de digitacao/audio ("cartao inte" => Inter)
  const card = new RegExp(
    `${PAYMENT_VERB_PREFIX}(?:\\b(?:no|na|em|pelo|pela|com)\\s+)?\\bcartao\\b(?:\\s+de\\s+credito\\b)?(?:\\s+(?:do|da|de)\\b)?`,
  ).exec(normalized);
  if (card) {
    const prefixEnd = card.index + card[0].length;
    const tail = normalized.slice(prefixEnd);
    const wordMatches = [...tail.matchAll(/[a-z0-9]+/g)].slice(0, 2);
    const words = wordMatches.map((match) => ({
      text: match[0],
      end: prefixEnd + (match.index ?? 0) + match[0].length,
    }));

    const candidates =
      words.length >= 2
        ? [words.slice(0, 2), words.slice(0, 1)]
        : words.length === 1
          ? [words.slice(0, 1)]
          : [];

    for (const candidateWords of candidates) {
      const candidate = candidateWords.map((word) => word.text).join(" ");
      const resolution = resolveClosestOption(candidate, CARD_OPTIONS);
      if (resolution.status === "matched") {
        return {
          paymentMethod: "credit_card",
          cardName: resolution.option.value,
          spans: [[card.index, candidateWords[candidateWords.length - 1].end]],
        };
      }
    }

    // Mencionou cartao mas o nome nao bate com o catalogo: repassa o texto cru.
    // O executor compara com os cartoes do usuario e pergunta se precisar.
    const first = words[0];
    const isGenericWord = !first || /^(credito|de|do|da|e)$/.test(first.text);
    return {
      paymentMethod: "credit_card",
      cardName: isGenericWord ? null : first.text,
      spans: [[card.index, first ? first.end : prefixEnd]],
    };
  }

  const byName = findCardByName(normalized);
  if (byName) return byName;

  const credit = new RegExp(
    `${PAYMENT_VERB_PREFIX}(?:\\b(?:no|na|em)\\s+)?\\bcredito\\b`,
  ).exec(normalized);
  if (credit) {
    return {
      paymentMethod: "credit_card",
      cardName: null,
      spans: [[credit.index, credit.index + credit[0].length]],
    };
  }

  return { paymentMethod: null, cardName: null, spans: [] };
}

const ACTION_VERBS_EDGE =
  /^(?:eu\s+)?(?:gastei|comprei|paguei|pago|pagou|recebi|recebido|recebeu|ganhei|vendi|vendido|entrou|saiu|caiu|foi|foram|adicione|adiciona|adicionar|registre|registra|registrar|lance|lanca|lancar|anote|anota|anotar|coloca|coloque|colocar|depositei|depositou|transferi|transferiu|mandei|mandou|enviei|enviou|devolveu|passou|fez)\b|\b(?:e\s+|me\s+)?(?:gastei|comprei|paguei|pago|pagou|recebi|recebido|recebeu|ganhei|vendi|vendido|entrou|saiu|caiu|mandou|enviou|transferiu|depositou|devolveu|passou|me|pra mim|para mim)$/i;

function buildDescription(original: string, spans: Span[]): string | null {
  // Remove os trechos de valor/pagamento mantendo a grafia original do usuario.
  const chars = original.split("");
  for (const [start, end] of spans) {
    for (let i = start; i < end && i < chars.length; i += 1) chars[i] = " ";
  }

  let text = chars
    .join("")
    .replace(/\b(?:parcelad[oa]|dividid[oa])\b.*$/i, " ")
    .replace(/\b\d{1,2}\s*x\b/gi, " ")
    .replace(/\b(?:hoje|ontem|anteontem|agora)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Remove conectores soltos no inicio/fim ("de", "no", "com", "por"...)
  const connectors =
    /^(?:de|do|da|dos|das|no|na|nos|nas|em|com|por|pelo|pela|pra|para|um|uma|uns|umas|o|a|os|as|meu|minha|me|e|que)\s+|\s+(?:de|do|da|dos|das|no|na|nos|nas|em|com|por|pelo|pela|pra|para|um|uma|me|e|que)$/i;
  let previous = "";
  while (previous !== text) {
    previous = text;
    text = text
      .replace(ACTION_VERBS_EDGE, "")
      .replace(connectors, "")
      .replace(/^[-,.:;]+|[-,.:;]+$/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  if (!text || !/[a-zA-ZÀ-ÿ]/.test(text)) return null;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const AMBIGUOUS_OR_CONVERSATIONAL_FOR_FAST_PATH =
  /\b(me|mim|comigo|nos|vc|voce|ela|ele|eles|elas|isso|isto|essa|esse|aquela|aquele|mesm[oa]|anterior|nao|nem|nunca|na\s+verdade|era|seria|foi\s+mal|desculpa|errad[oa]|acho|talvez|mas|porem|porque|pq|se|quase|desfaz|estorna|cancela|muda|troca|conta\s+de|contas|fatura|boleto|devolveu|emprest\w*)\b|[?\n;]/;

export function isSafeForLocalCreateFastPath(messageText: string): boolean {
  const normalized = normalizeText(messageText.trim().normalize("NFC"));
  if (!normalized) return false;
  return !AMBIGUOUS_OR_CONVERSATIONAL_FOR_FAST_PATH.test(normalized);
}

export function buildLocalFallbackCommand(
  messageText: string,
): BFinanceCommand | null {
  const original = messageText.trim().normalize("NFC");
  if (!original) return null;

  const normalized = normalizeText(original);
  if (normalized.length !== original.length) return null;
  if (NON_CREATE_HINTS.test(normalized)) return null;

  const amount = findAmount(normalized);
  if (!amount) return null;

  const payment = findPayment(normalized);
  const description = buildDescription(original, [
    amount.span,
    ...payment.spans,
  ]);
  if (!description) return null;

  const isCard = payment.paymentMethod === "credit_card";
  const isIncome = !isCard && INCOME_HINTS.test(normalized);

  return {
    action: "create",
    resource: isCard ? "card_transaction" : "transaction",
    transactionType: isIncome ? "income" : "expense",
    data: {
      description,
      amount: amount.value,
      category: null,
      date: null,
      cardName: payment.cardName,
      paymentMethod: payment.paymentMethod,
      installmentCount: null,
    },
    ...(isCard
      ? {
          scope: {
            includeNormalTransactions: false,
            includeCardTransactions: true,
            cardName: payment.cardName,
            excludeCardTransactions: false,
            paymentMethod: "credit_card" as const,
            excludePaymentMethod: null,
          },
        }
      : {}),
    confidence: 0.6,
  };
}
