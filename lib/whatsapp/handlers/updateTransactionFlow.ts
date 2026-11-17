export type UpdateFlowRequest = {
  field?: string | null;
  value?: string | number | null;
};

export type UpdateFlowNextStep =
  | { kind: "apply"; field: string; value: string | number }
  | { kind: "ask_value"; field: string }
  | { kind: "ask_field" };

export type UpdateTargetStrategy = "recent" | "criteria" | "query";

export type CreatedTransactionCandidate = {
  date: string;
  createdAt?: string | null;
};

export function clearlyStartsNewCommand(messageText: string): boolean {
  const normalized = messageText
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
  return /^(gastei|comprei|recebi|ganhei|paguei|adicione|adicionar|adiciona|registre|registrar|registra|altere|alterar|altera|atualize|atualizar|atualiza|mude|mudar|muda|corrija|corrigir|corrigi|edite|editar|edita|troque|trocar|troca|quanto|liste|listar|lista|mostre|mostrar|mostra|resumo|saldo|ajuda|menu|!?ping|apague|apagar|apaga|delete|deletar|deleta|exclua|excluir|exclui|remova|remover|remove)\b/.test(
    normalized,
  );
}

export function resolveUpdateTargetStrategy(input: {
  reference?: "recent" | "latest" | null;
  hasExplicitTarget: boolean;
  hasRecentTarget: boolean;
  recentMatchesType: boolean;
}): UpdateTargetStrategy {
  if (
    !input.hasExplicitTarget &&
    input.hasRecentTarget &&
    input.recentMatchesType &&
    input.reference === "recent"
  ) {
    return "recent";
  }

  if (!input.hasExplicitTarget && input.reference !== "latest") {
    return "criteria";
  }

  return "query";
}

export function compareCreatedAtDescending(
  left: CreatedTransactionCandidate,
  right: CreatedTransactionCandidate,
): number {
  const createdAtComparison = (right.createdAt ?? "").localeCompare(
    left.createdAt ?? "",
  );
  if (createdAtComparison !== 0) return createdAtComparison;
  return right.date.localeCompare(left.date);
}

export function selectCandidateByNumber<T>(
  candidates: T[],
  messageText: string,
): T | null {
  const normalized = messageText.trim().replace(/^#/, "");
  if (!/^\d+$/.test(normalized)) return null;
  const index = Number(normalized) - 1;
  return Number.isInteger(index) && index >= 0
    ? (candidates[index] ?? null)
    : null;
}

export function isCancellationMessage(messageText: string): boolean {
  const normalized = messageText
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
  return /^(cancelar|cancela|cancelado|nao|n|nenhuma?|nenhum|nenhuma delas|deixa|deixa pra la|deixa quieto|sair|voltar|esquece|ignora)$/i.test(
    normalized,
  );
}

export function selectCandidate<T extends { description?: string }>(
  candidates: T[],
  messageText: string,
): T | null {
  const byNumber = selectCandidateByNumber(candidates, messageText);
  if (byNumber) return byNumber;

  const normalized = messageText
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();

  if (!normalized || normalized.length < 2) return null;

  const exactMatch = candidates.find((candidate) => {
    const desc = (candidate.description ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .trim();
    return desc === normalized;
  });
  if (exactMatch) return exactMatch;

  const partialMatches = candidates.filter((candidate) => {
    const desc = (candidate.description ?? "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .trim();
    return desc.includes(normalized) || normalized.includes(desc);
  });

  return partialMatches.length === 1 ? partialMatches[0] : null;
}

export function getNextUpdateStep(
  update?: UpdateFlowRequest,
): UpdateFlowNextStep {
  const field = update?.field?.trim();
  const value = update?.value;

  if (field && value !== null && value !== undefined && value !== "") {
    return { kind: "apply", field, value };
  }
  if (field) return { kind: "ask_value", field };
  return { kind: "ask_field" };
}

export function getNextUpdateStepAfterFieldSelection(
  update: UpdateFlowRequest | undefined,
  field: string,
  inlineValue?: string | number | null,
): UpdateFlowNextStep {
  return getNextUpdateStep({
    field,
    value:
      inlineValue !== null && inlineValue !== undefined && inlineValue !== ""
        ? inlineValue
        : update?.value,
  });
}
