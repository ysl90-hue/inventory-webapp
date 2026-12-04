export function formatWorkDate(now = new Date()) {
  // Applying KST's UTC+9 offset and the 07:00 cutoff yields UTC+2.
  return new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
