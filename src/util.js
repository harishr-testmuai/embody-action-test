/** Quotes a string for a POSIX shell. */
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
