import { describe, expect, it } from "vite-plus/test";
import { parseVoiceCommand, type VoiceCommandContext } from "./voiceCommandParser.ts";

const draftCtx = (overrides: Partial<VoiceCommandContext> = {}): VoiceCommandContext => ({
  voiceApprovalsEnabled: true,
  isSpeakingOrInGuardTail: false,
  turnRunning: false,
  draftBeforeSend: true,
  ...overrides,
});

describe("parseVoiceCommand draft review commands", () => {
  it("maps whole-utterance send phrases to send_draft in review mode", () => {
    for (const phrase of [
      "enviar",
      "Enviar!",
      "envia",
      "envia isso",
      "manda",
      "mande",
      "pode enviar",
      "send",
      "send it",
      "submit",
    ]) {
      expect(parseVoiceCommand(phrase, draftCtx())).toEqual({ type: "send_draft" });
    }
  });

  it("maps whole-utterance clear phrases to clear_draft in review mode", () => {
    for (const phrase of [
      "limpar",
      "limpa",
      "apagar",
      "apaga",
      "descartar",
      "clear",
      "discard",
      "cancela",
      "cancelar",
      "cancel",
    ]) {
      expect(parseVoiceCommand(phrase, draftCtx())).toEqual({ type: "clear_draft" });
    }
  });

  it("maps whole-utterance new-thread phrases to new_thread in review mode", () => {
    for (const phrase of ["nova thread", "nova conversa", "novo chat", "new thread", "new chat"]) {
      expect(parseVoiceCommand(phrase, draftCtx())).toEqual({ type: "new_thread" });
    }
    expect(parseVoiceCommand("nova thread", draftCtx({ draftBeforeSend: false }))).toEqual({
      type: "message",
      text: "nova thread",
    });
  });

  it("leaves send/clear words as normal message text outside review mode", () => {
    for (const phrase of ["enviar", "send", "limpar", "clear"]) {
      expect(parseVoiceCommand(phrase, draftCtx({ draftBeforeSend: false }))).toEqual({
        type: "message",
        text: phrase,
      });
    }
  });

  it("does not hijack sentences that merely contain a command word", () => {
    expect(parseVoiceCommand("vou enviar o relatório amanhã", draftCtx())).toEqual({
      type: "message",
      text: "vou enviar o relatório amanhã",
    });
  });

  it("keeps interrupt and approval precedence over draft commands", () => {
    expect(parseVoiceCommand("cancela", draftCtx({ turnRunning: true }))).toEqual({
      type: "interrupt",
    });
    expect(
      parseVoiceCommand("sim", draftCtx({ activeApproval: { requestId: "req-1" } })),
    ).toMatchObject({ type: "approval", requestId: "req-1", decision: "accept" });
  });
});
