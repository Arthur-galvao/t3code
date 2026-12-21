export type VoiceCommandIntent =
  | {
      readonly type: "approval";
      readonly requestId: string;
      readonly decision: "accept" | "acceptForSession" | "decline";
      readonly requiresReadBack: boolean;
    }
  | { readonly type: "interrupt" }
  | { readonly type: "send_draft" }
  | { readonly type: "clear_draft" }
  | { readonly type: "new_thread" }
  | { readonly type: "message"; readonly text: string };

export interface VoiceCommandContext {
  readonly activeApproval?: {
    readonly requestId: string;
    readonly isDestructive?: boolean;
  } | null;
  readonly voiceApprovalsEnabled: boolean;
  readonly isSpeakingOrInGuardTail: boolean;
  readonly turnRunning: boolean;
  /** Enables draft commands: a bare "send"/"clear" only acts as a command in review mode. */
  readonly draftBeforeSend?: boolean;
}

const APPROVE_PHRASES = new Set([
  "aprova",
  "aprovar",
  "pode aprovar",
  "sim",
  "aceita",
  "aceitar",
  "pode",
  "autoriza",
  "approve",
  "yes",
  "allow",
  "accept",
]);

const SESSION_APPROVE_PHRASES = new Set([
  "aprova pra sessao",
  "aprova para sessao",
  "aprova sempre",
  "sempre",
  "accept for session",
  "approve for session",
  "allow always",
]);

const DENY_PHRASES = new Set([
  "nega",
  "negar",
  "nao",
  "recusa",
  "recusar",
  "cancela",
  "cancelar",
  "deny",
  "no",
  "reject",
  "decline",
  "cancel",
]);

const INTERRUPT_PHRASES = new Set(["para", "parar", "espera", "cancela", "stop", "wait", "cancel"]);

const SEND_DRAFT_PHRASES = new Set([
  "enviar",
  "envia",
  "envia isso",
  "envia ai",
  "manda",
  "mandar",
  "mande",
  "manda isso",
  "manda ai",
  "pode enviar",
  "pode mandar",
  "enviar prompt",
  "send",
  "send it",
  "send message",
  "submit",
]);

const CLEAR_DRAFT_PHRASES = new Set([
  "limpar",
  "limpa",
  "limpa isso",
  "apagar",
  "apaga",
  "apaga isso",
  "descartar",
  "descarta",
  "descartar texto",
  "apagar texto",
  "limpar texto",
  "pode limpar",
  "pode apagar",
  "cancela",
  "cancelar",
  "cancel",
  "clear",
  "clear draft",
  "discard",
  "discard draft",
  "erase",
]);

const NEW_THREAD_PHRASES = new Set([
  "nova thread",
  "nova conversa",
  "novo chat",
  "novo topico",
  "new thread",
  "new chat",
  "new topic",
]);

function normalizeUtterance(utterance: string): string {
  return utterance
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseVoiceCommand(utterance: string, ctx: VoiceCommandContext): VoiceCommandIntent {
  const normalized = normalizeUtterance(utterance);
  const activeApproval = ctx.activeApproval ?? null;
  const canDecideApproval =
    ctx.voiceApprovalsEnabled && !ctx.isSpeakingOrInGuardTail && activeApproval !== null;

  if (canDecideApproval) {
    const requiresReadBack = Boolean(activeApproval.isDestructive);
    if (SESSION_APPROVE_PHRASES.has(normalized)) {
      return {
        type: "approval",
        requestId: activeApproval.requestId,
        decision: "acceptForSession",
        requiresReadBack,
      };
    }
    if (APPROVE_PHRASES.has(normalized)) {
      return {
        type: "approval",
        requestId: activeApproval.requestId,
        decision: "accept",
        requiresReadBack,
      };
    }
    if (DENY_PHRASES.has(normalized)) {
      return {
        type: "approval",
        requestId: activeApproval.requestId,
        decision: "decline",
        requiresReadBack: false,
      };
    }
  }

  if (ctx.turnRunning && INTERRUPT_PHRASES.has(normalized)) {
    return { type: "interrupt" };
  }

  if (ctx.draftBeforeSend === true) {
    if (SEND_DRAFT_PHRASES.has(normalized)) {
      return { type: "send_draft" };
    }
    if (CLEAR_DRAFT_PHRASES.has(normalized)) {
      return { type: "clear_draft" };
    }
    if (NEW_THREAD_PHRASES.has(normalized)) {
      return { type: "new_thread" };
    }
  }

  return { type: "message", text: utterance.trim() };
}
