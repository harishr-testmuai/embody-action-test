/** Quotes a string for a POSIX shell. */
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** Replaces every secret value in `text` with ***, for text GitHub does not mask (summaries, comments). */
export function maskSecrets(text, secrets) {
  let out = String(text);
  for (const secret of secrets) if (secret) out = out.split(secret).join("***");
  return out;
}
