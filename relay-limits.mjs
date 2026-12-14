export const dailyBudget = 1_000_000_000;
export const monthlyBudget = 15_000_000_000;
export const dailyGenerations = 40;

// GPT-5.4 mini standard rates in billionths of USD per token.
export function openAICost(input, output, cached = 0) {
  return (input - cached) * 750 + cached * 75 + output * 4500;
}

export function reserveOpenAICost(body, outputLimit) {
  // Reserve at uncached rates. UTF-8 bytes bound text tokens, with room for
  // provider framing. No tools, media or service-tier overrides are enabled.
  return openAICost(Buffer.byteLength(body) + 2048, outputLimit);
}

export function isIrrelevantSolicitation(text) {
  const value = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/gu, ' ').trim();
  const legitimate = /\b(?:quero (?:marcar|agendar|uma consulta|atendimento)|quanto custa (?:a consulta|o acompanhamento)|meu (?:treino|plano|pagamento)|minha (?:dieta|consulta|cobranca)|ja sou (?:aluno|paciente)|preciso de (?:suporte|ajuda com))\b/u;
  if (legitimate.test(value)) return false;
  const unsolicited = /\b(?:oferecemos|gostaria de oferecer|posso (?:te |lhe )?oferecer|proposta comercial|vendemos|somos uma agencia|temos uma oferta|oferta exclusiva|divulgue sua empresa)\b/u;
  const sales = /\b(?:marketing|trafego pago|seguidores|leads|publicidade|emprestimo|consorcio|maquininha|criacao de sites|plano de internet|credito pre.aprovado|seo)\b/u;
  const scam = /\b(?:voce (?:foi sorteado|ganhou um premio)|clique para resgatar|renda garantida|multiplique seu pix|aposta com lucro garantido)\b/u;
  return (unsolicited.test(value) && sales.test(value)) || scam.test(value);
}
