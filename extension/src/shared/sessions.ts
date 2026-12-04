// What the sessions list shows for what is typed in its search box: the sessions whose title holds every word typed
// (ignoring case and accents), then those dsh found the words in (their own text), each once, in the list's order.
import type { SessionRow, SessionsView } from './model.ts'

/** Text compared without case or accents: "Café" finds "cafe". */
export function folded(text: string): string {
  return text.normalize('NFKD').replace(/\p{Mn}/gu, '').toLocaleLowerCase('en-US')
}

/** The words typed, folded; none for an empty box. */
export function searchWords(query: string): string[] {
  return folded(query).split(/\s+/).filter((word) => word !== '')
}

/** A row's title holds every word. */
export function titleMatches(row: SessionRow, words: readonly string[]): boolean {
  const title = folded(row.title)
  return words.every((word) => title.includes(word))
}

/**
 * The rows to show for a query, with dsh's snippet for those found by their text. Every row when the box is empty;
 * dsh's matches count only while they are for this very query.
 */
export function filterSessions(view: Pick<SessionsView, 'rows' | 'search'>, query: string): { readonly row: SessionRow; readonly snippet: string | undefined }[] {
  const words = searchWords(query)
  if (words.length === 0) return view.rows.map((row) => ({ row, snippet: undefined }))
  const found = view.search !== undefined && view.search.query.trim() === query.trim() ? new Map(view.search.matches.map((match) => [match.id, match.snippet])) : new Map<string, string>()
  return view.rows.flatMap((row) => {
    const byTitle = titleMatches(row, words)
    const snippet = found.get(row.id)
    return byTitle || snippet !== undefined ? [{ row, snippet: byTitle ? undefined : snippet }] : []
  })
}
