// "Sites this session" (PLAN §4.5): the sites the open session's commands were allowed or denied through Fieldbook's
// proxy, as the agent keeps them, each with a way to forget its answer. A site forgotten is as if never answered: with
// "Ask per site" it is asked about again the next time a command reaches it, with the question's card; with "Every
// site" one on the internet goes through without a question (a host on the local network is asked about again).
// Forgetting allows nothing that the setting did not already allow, so it needs no dialog; allowing a site again goes
// through the card's own "Allow for this session" and VS Code's dialog, as the first time did. The agent closes the
// connections a forgotten allowance let through.
//
// The list is the host's own copy, asked of the agent when the open session changes and whenever the questions
// waiting change or an answer is forgotten (here, in another window or in `fieldbook run`): the agent's version of
// its questions moves then, which every window follows. The page names a site by its session and key; only a site in
// this copy is forgotten, for the session it was listed for, which must be the one open.
import type { NetworkMode, SiteAnswer } from '@fieldbook/shared'
import type { AnsweredSiteView, SessionSitesView } from '../../shared/model.ts'
import { showControls } from '../../shared/text.ts'

export interface SessionSitesOptions {
  /** What the agent keeps of a session's sites; throws when it cannot be asked. */
  readonly list: (sessionId: string) => Promise<readonly SiteAnswer[]>
  /** Forget a session's answer for a site. */
  readonly forget: (sessionId: string, site: { readonly host: string; readonly port: number }) => Promise<'forgotten' | 'gone'>
  /** The list changed: draw it again. */
  readonly changed: () => void
  /** Tell the person, in a short notice: a site that could not be forgotten, and why; `undefined` takes it away. */
  readonly notice: (text: string | undefined) => void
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
      internet: !site.denied && site.internet,
      lanAddresses: site.denied || !site.lan ? [] : site.addresses.map((address) => showControls(address)),
    }))
    .sort((one, other) => one.label.localeCompare(other.label))
}

export class SessionSites {
  readonly #options: SessionSitesOptions
  #sessionId: string | undefined
  #mode: NetworkMode = 'off'
  #sites: readonly SiteAnswer[] = []
  #view: SessionSitesView | undefined
  /** Counts each asking: an answer that comes after a later asking began is not kept. */
  #asked = 0

  constructor(options: SessionSitesOptions) {
    this.#options = options
  }

  /** The list for the panel: the open session's; `undefined` with no session open, or no proxy. */
  get view(): SessionSitesView | undefined {
    return this.#view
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
    this.#view = this.#viewOf([])
    this.reload()
  }

  /** The questions waiting changed, an answer was forgotten, or how commands reach the network: ask for the list again. */
  questionsChanged(mode: NetworkMode): void {
    const before = this.#mode
    this.#mode = mode
    if (mode !== before) this.#set(this.#sites)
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
   * Forget the open session's answer for a site the page names by its session and key: only one in the host's own copy
   * of the list, for the session it was listed for, and only while that session is the one open. The person is told
   * when nothing was forgotten, and the list is asked for again.
   * @returns `forgotten`; `gone` when the agent had no such answer any more; `unknown` when the copy has no such site.
   * @throws an Error that says which site, when the agent cannot be asked.
   */
  async forget(sessionId: string, key: string): Promise<'forgotten' | 'gone' | 'unknown'> {
    const site = sessionId === this.#sessionId ? this.#sites.find((candidate) => answeredSiteKey(candidate.site) === key && (candidate.allowed || candidate.denied)) : undefined
    if (site === undefined) {
      this.#options.log.warn(`The site ${JSON.stringify(key.slice(0, 80))} is not in the list of the session open here: nothing forgotten.`)
      this.#options.notice('That site is no longer in the list of the session open here, so nothing was forgotten.')
      this.reload()
      return 'unknown'
    }
    try {
      const outcome = await this.#options.forget(sessionId, site.site)
      if (outcome === 'forgotten') {
        this.#options.log.info(`${site.label} forgotten for session ${sessionId}.`)
        this.#options.notice(undefined)
      } else {
        this.#options.log.info(`${site.label} had no answer to forget for session ${sessionId} any more.`)
        this.#options.notice(`${showControls(site.label)} had no answer to forget any more: it was forgotten elsewhere, or the session is over.`)
      }
      return outcome
    } catch (error) {
      throw new Error(`Fieldbook could not forget the answer for ${showControls(site.label)}: ${showControls(error instanceof Error ? error.message : String(error))}`)
    } finally {
      this.reload()
    }
  }

  #viewOf(sites: readonly SiteAnswer[]): SessionSitesView | undefined {
    if (this.#sessionId === undefined || this.#mode === 'off') return undefined
    return { sessionId: this.#sessionId, everySite: this.#mode === 'every-site', sites: answeredSiteViews(sites) }
  }

  #set(sites: readonly SiteAnswer[]): void {
    const view = this.#viewOf(sites)
    this.#sites = sites
    if (JSON.stringify(view) === JSON.stringify(this.#view)) return
    this.#view = view
    this.#options.changed()
  }
}
