/** Two different languages are both called KQL, so each is shown with its vendor. */
export function queryLanguageLabel(language: string | null | undefined): string {
  switch ((language ?? '').toUpperCase()) {
    case 'KUERY': return 'KQL (Elastic)';
    case 'KQL': return 'KQL (Microsoft)';
    case 'ESQL': return 'ES|QL';
    default: return language ?? '';
  }
}
