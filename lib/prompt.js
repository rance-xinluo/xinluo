/**
 * Escape data that is interpolated into a tag-delimited prompt block. This is
 * not a substitute for treating quoted material as data, but it stops a closing
 * tag inside a record title or transcript from breaking out of its block.
 */
export function escapePromptData(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
