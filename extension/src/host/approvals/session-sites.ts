// "Sites this session" (PLAN §4.5): the sites the open session's commands were allowed or denied through Fieldbook's
// proxy, as the agent keeps them, each with a way to forget its answer. A site forgotten is asked about again the
// next time a command reaches it, with the question's card; forgetting allows nothing, so it needs no dialog, and
// allowing it again goes through the card's own "Allow for this session" and VS Code's dialog, as the first time did.
// The agent closes the connections a forgotten allowance let through.
//
// The list is the host's own copy, asked of the agent when the open session changes and whenever the questions
// waiting change (an answer, here, in another window or in `fieldbook run`, takes one away); the page names a site
// by its key, and only a site in this copy is forgotten, for the session it was listed for.
import type { NetworkMode, SiteAnswer } from '@fieldbook/shared'
import type { AnsweredSiteView } from '../../shared/model.ts'
import { showControls } from '../../shared/text.ts'

export interface SessionSitesOptions {
  /** What the agent keeps of a session's sites; throws when it cannot be asked. */
  readonly list: (sessionId: string) => Promise<readonly SiteAnswer[]>
  /** Forget a session's answer for a site. */
  readonly forget: (sessionId: string, site: { readonly host: string; readonly port: number }) => Promise<'forgotten' | 'gone'>
  /** The list changed: draw it again. */
  readonly changed: () => void
  readonly log: { info(line: string): void; warn(line: string): void }
}

/** A site's key, as the page names it: `host:port`, an IPv6 address in brackets (the agent's own siteKey). */
export function answeredSiteKey(site: { readonly host: string; readonly port: number }): string {
  return `${site.host.includes(':') ? `[${site.host}]` : site.host}:${site.port}`
}

/** The list as the panel draws it: sites allowed or denied, by name; one kept with neither (asked again) left out. */
export function answeredSiteViews(sites: readonly SiteAnswer[]): AnsweredSiteView[] {
  return sites
    .filter((site) => site.allowed || site.denied)
    .map((site) => ({
      key: answeredSiteKey(site.site),
      label: showControls(site.label),
      answer: site.denied ? ('denied' as const) : ('allowed' as const),
      lanAddresses: site.denied || !site.lan ? [] : site.addresses.map((address) => showControls(address)),
    }))
    .sort((one, other) => one.label.localeCompare(other.label))
}

export class SessionSites {
  readonly #options: SessionSitesOptions
  #sessionId: string | undefined
  #mode: NetworkMode = 'off'
  #sites: readonly SiteAnswer[] = []
  #views: readonly AnsweredSiteView[] = []
  /** Counts each asking: an answer that comes after a later asking began is not kept. */
  #asked = 0

  constructor(options: SessionSitesOptions) {
    this.#options = options
  }

  /** The list for the panel: the open session's. */
  get views(): readonly AnsweredSiteView[] {
    return this.#views
  }

  /**
   * The session the panel shows, at each refresh (before the state is made): its list is asked for when it is another
   * than before, and the last one's is not drawn meanwhile.
   */
  follow(sessionId: string | undefined): void {
    if (sessionId === this.#sessionId) return
    this.#sessionId = sessionId
    // Not `changed`: the refresh under way draws it.
    this.#sites = []
    this.#views = []
    this.reload()
  }

  /** The questions waiting changed (or how commands reach the network): ask for the list again. */
  questionsChanged(mode: NetworkMode): void {
    this.#mode = mode
    this.reload()
  }

  /** Ask the agent for the open session's list again. Nothing is asked when commands do not go through the proxy. */
  reload(): void {
    const sessionId = this.#sessionId
    const asked = ++this.#asked
    if (sessionId === undefined || this.#mode === 'off') {
      this.#set([])
      return
    }
    void this.#options.list(sessionId).then(
      (sites) => {
        if (asked === this.#asked && sessionId === this.#sessionId) this.#set(sites)
      },
      (error: unknown) => {
        // The agent cannot be asked (stopped, starting): nothing is shown as answered until it can.
        if (asked === this.#asked && sessionId === this.#sessionId) this.#set([])
        this.#options.log.warn(`Fieldbook could not read the sites of session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      },
    )
  }

  /**
   * Forget the open session's answer for a site the page names by its key: only one in the host's own copy of the
   * list, for the session it was listed for.
   * @returns `forgotten`; `gone` when the agent had no such answer any more; `unknown` when the copy has no such site.
   * @throws an Error that says which site, when the agent cannot be asked.
   */
  async forget(key: string): Promise<'forgotten' | 'gone' | 'unknown'> {
    const sessionId = this.#sessionId
    const site = this.#sites.find((candidate) => answeredSiteKey(candidate.site) === key && (candidate.allowed || candidate.denied))
    if (sessionId === undefined || site === undefined) {
      this.#options.log.warn(`The site ${JSON.stringify(key.slice(0, 80))} is not in this session's list: nothing forgotten.`)
      return 'unknown'
    }
    try {
      const outcome = await this.#options.forget(sessionId, site.site)
      this.#options.log.info(outcome === 'forgotten' ? `${site.label} forgotten for session ${sessionId}: asked again next time.` : `${site.label} had no answer to forget for session ${sessionId} any more.`)
      return outcome
    } catch (error) {
      throw new Error(`Fieldbook could not forget the answer for ${showControls(site.label)}: ${showControls(error instanceof Error ? error.message : String(error))}`)
    } finally {
      this.reload()
    }
  }

  #set(sites: readonly SiteAnswer[]): void {
    const views = answeredSiteViews(sites)
    this.#sites = sites
    if (JSON.stringify(views) === JSON.stringify(this.#views)) return
    this.#views = views
    this.#options.changed()
  }
}
