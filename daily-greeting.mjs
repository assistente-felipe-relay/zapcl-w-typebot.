const calendar = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23',
});

export function greetingFor(timestamp) {
  const parts = Object.fromEntries(calendar.formatToParts(timestamp).map(({ type, value }) => [type, value]));
  const hour = Number(parts.hour);
  return {
    day: [parts.year, parts.month, parts.day].join('-'),
    phrase: hour < 6 || hour >= 18 ? 'Boa noite' : hour < 12 ? 'Bom dia' : 'Boa tarde',
  };
}

export function withoutOpeningGreeting(text) {
  return text.replace(/^(?:\s*[*_]*(?:ol[áa]\s*[,!–-]?\s*)?[*_]*(?:bom dia|boa tarde|boa noite)[*_]*(?:\s*[,!.:;–-]+[*_]*\s*|\s*\n\s*|\s*$))+/iu, '').trim();
}
