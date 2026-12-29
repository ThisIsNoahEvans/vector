// Command lines and journal text may contain inline credentials. Keep numeric token counts.
export function redact(key, value) {
  if (/^(cmd|cmdline|command|commandline|args|argv|env|environment|lastJournalError|cookie|authorization|credentials?|token|keyMaterial)$/i.test(key) ||
      /(?:password|secret|api[_-]?key|private[_-]?key|access[_-]?token|refresh[_-]?token)$/i.test(key) ||
      (key === 'tokens' && typeof value !== 'number')) return undefined;
  if (typeof value === 'string') return value.replace(/\b(?:apmc?_[\w-]+|Bearer\s+\S+|github_pat_[\w-]+|gh[pousr]_[\w]+|sk-[\w-]{12,})/gi, '[redacted]');
  return value;
}
