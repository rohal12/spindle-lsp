/** Keep author-controlled text inert while retaining callers' own layout and colors. */
export function escapeTerminalText(text: string): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g,
    character => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`);
}
