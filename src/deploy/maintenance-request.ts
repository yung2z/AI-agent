/** Parsing identifies intent and a reference only. It never produces executable parameters. */
export function maintenanceReference(input: string): string | undefined {
  if (input.length > 4096 || /[\x00-\x1f\x7f]/.test(input)) return undefined;
  const value = input.trim();
  const command = /(?:^|\s)(?:обнови(?:ть|те)?|обновление|update|перевыкати|передеплой|запушил|залил|изменения|новую версию|новые коммиты)(?:\s|$)/i.test(value);
  const references = value.match(/https?:\/\/[^\s<>"']+|\b[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b/gi) ?? [];
  if (references.length !== 1) return undefined;
  const reference = references[0]!.replace(/[.,!?]+$/, "");
  if (!command && value !== reference) return undefined;
  if (!command && reference.startsWith("https://github.com/")) return undefined;
  return reference;
}
