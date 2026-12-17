export type VoiceCommandIntent =
  | {
      readonly type: "approval";
      readonly requestId: string;
      readonly decision: "accept" | "acceptForSession" | "decline";
      readonly requiresReadBack: boolean;
    }
  | { readonly type: "interrupt" }
  | { readonly type: "message"; readonly text: string };

export interface VoiceCommandContext {
  readonly activeApproval?: {
    readonly requestId: string;
    readonly isDestructive?: boolean;
  } | null;
  readonly voiceApprovalsEnabled: boolean;
  readonly isSpeakingOrInGuardTail: boolean;
  readonly turnRunning: boolean;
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

  return { type: "message", text: utterance.trim() };
}
