// Notifications and the view's badge (PLAN §4.4): told when the panel is hidden (or as the setting says), in
// Fieldbook's own words with at most a plain title; "finished" waits for the session's subagents; the badge counts what
// needs the person, as dsh and the other windows have it.
import { describe, expect, it } from 'vitest'
import { badgeTooltip, Notifier, plainTitle } from '../../src/host/notify.ts'
import { harness, until } from './host-harness.ts'

describe('what a notification says', () => {
  it('names a session by a plain title: no link, icon, Markdown or hidden character of the model\'s gets through', () => {
    expect(plainTitle('Fix the flaky retry test')).toBe('“Fix the flaky retry test”')
    expect(plainTitle('[Click me](command:x?%7B%7D) $(alert) **now**')).toBe('“Click me command:x?%7B%7D alert now”')
    expect(plainTitle('a‮b\u0000c\nd')).toBe('“a b c d”')
    expect(plainTitle(`${'x'.repeat(80)}`)).toHaveLength(TITLE_WITH_QUOTES)
    expect(plainTitle(undefined)).toBe('“Untitled session”')
    expect(plainTitle('<img src=x>')).toBe('“img src=x”')
  })

  it('tells each change once, nothing of how things stood at first, and "finished" only once nothing of the session works', () => {
    const notifier = new Notifier()
    const stand = (busy: boolean, waiting?: 'ok' | 'answer') => ({ title: 'Fix it', busy, waiting })
    expect(notifier.observe(new Map([['s', stand(true, 'ok')]]), true)).toEqual([])
    expect(notifier.observe(new Map([['s', stand(true)]]), true)).toEqual([])
    expect(notifier.observe(new Map([['s', stand(true, 'answer')]]), true)).toEqual([{ sessionId: 's', key: 's:needs:', text: 'Fieldbook has a question for you: “Fix it”' }])
    expect(notifier.observe(new Map([['s', stand(true)]]), true)).toEqual([])
    // Not told (the panel is in view): taken in all the same.
    expect(notifier.observe(new Map([['s', stand(false)]]), false)).toEqual([])
    expect(notifier.observe(new Map([['s', stand(true)]]), true)).toEqual([])
    expect(notifier.observe(new Map([['s', stand(false)]]), true)).toEqual([{ sessionId: 's', key: 's:finished::2', text: 'Fieldbook finished: “Fix it”' }])
    expect(badgeTooltip(1, 2)).toBe('Fieldbook: 1 session needs you, 2 finished unread')
  })
})

const TITLE_WITH_QUOTES = 48 + 2

describe('notifications and the badge, through the host', () => {
  it('tells of a finished turn and of an OK needed when the panel is hidden, and Show opens the panel', async () => {
    const h = harness()
    await h.host.start()
    h.host.setVisible(false)
    await h.host.send('Hello.', [])
    await until(() => h.notifications.length === 1, 'the notification')
    expect(h.notifications).toEqual(['Fieldbook finished: “Untitled session”'])
    const sessionId = h.host.state.conversation?.sessionId ?? ''
    h.show = true
    h.backend.askApproval(sessionId, 'npm install')
    await until(() => h.notifications.length === 2, 'the second')
    await until(() => h.commands.includes('showPanel'), 'Show to open the panel')
    expect(h.notifications[1]).toBe('Fieldbook needs your OK: “Untitled session”')
    await until(() => h.badges.at(-1)?.count === 1, 'the badge')
    expect(h.badges.at(-1)).toEqual({ count: 1, tooltip: 'Fieldbook: 1 session needs you' })
    await h.host.dispose()
  })

  it('says nothing while the panel is in view, or with the setting never; always says, with it always', async () => {
    for (const [notify, visible, told] of [['whenHidden', true, 0], ['never', false, 0], ['always', true, 1]] as const) {
      const h = harness({ settings: { notify } })
      await h.host.start()
      h.host.setVisible(visible)
      await h.host.send('Hello.', [])
      await until(() => h.host.state.conversation?.items.some((item) => item.kind === 'summary') === true, 'the turn')
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(h.notifications, notify).toHaveLength(told)
      await h.host.dispose()
    }
  })

  it('takes an OK given in another window off the badge, and tells "finished" only once the subagents are done', async () => {
    const h = harness()
    await h.host.start()
    h.host.setVisible(false)
    const other = h.backend.addSession({ cwd: '/home/you/project', title: 'Run the build', running: true })
    const child = h.backend.addSession({ cwd: '/home/you/project', parent: other, running: true })
    await h.host.reloadSessions()
    const eventId = h.backend.askApproval(other, 'npm run build')
    await until(() => h.badges.at(-1)?.count === 1, 'the badge')
    // Answered in another window: dsh tells this one it is gone.
    h.backend.requestGone(eventId)
    await until(() => h.badges.at(-1)?.count === 0, 'the badge cleared')
    h.backend.touch(other, { running: false })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.notifications.filter((text) => text.startsWith('Fieldbook finished'))).toEqual([])
    h.backend.touch(child, { running: false })
    await until(() => h.notifications.some((text) => text === 'Fieldbook finished: “Run the build”'), 'finished, once the subagent is done')
    await h.host.dispose()
  })

  it('counts a session that finished unread, and no longer once another window has seen it', async () => {
    const h = harness()
    h.memory.set('fieldbook.seenSessions', JSON.stringify([]))
    await h.host.start()
    const other = h.backend.addSession({ cwd: '/home/you/project', title: 'Earlier', running: false, updatedAt: 1000 })
    // Seen here once, before it changed again.
    h.memory.set('fieldbook.seenSessions', JSON.stringify([[other, 1000]]))
    await h.host.reloadSessions()
    h.backend.touch(other, { updatedAt: 5000 })
    await until(() => h.badges.at(-1)?.count === 1, 'the badge')
    expect(h.badges.at(-1)?.tooltip).toBe('Fieldbook: 1 finished unread')
    // Another window had it open and in view: its mark is shared.
    h.memory.set('fieldbook.seenSessions', JSON.stringify([[other, 5000]]))
    h.host.environmentChanged()
    await until(() => h.badges.at(-1)?.count === 0, 'seen elsewhere')
    await h.host.dispose()
  })

  it('says nothing between a goal\'s rounds, and "finished" once the goal stops', async () => {
    const h = harness()
    await h.host.start()
    h.host.setVisible(false)
    const other = h.backend.addSession({ cwd: '/home/you/project', title: 'Goal session', running: true, preset: 'fieldbook-g' })
    h.backend.giveGoal(other, 12)
    await h.host.reloadSessions()
    for (let round = 0; round < 3; round += 1) {
      h.backend.touch(other, { running: false })
      await new Promise((resolve) => setTimeout(resolve, 30))
      h.backend.touch(other, { running: true })
      await new Promise((resolve) => setTimeout(resolve, 30))
    }
    expect(h.notifications).toEqual([])
    // It ran out of rounds: its last turn ends, and that is told.
    h.backend.changeGoalElsewhere(other, { phase: 'blocked', operation: 'block' })
    h.backend.touch(other, { running: false })
    await until(() => h.notifications.length === 1, 'finished')
    expect(h.notifications).toEqual(['Fieldbook finished: “Goal session”'])
    await h.host.dispose()
  })

  it('tells a change once on this computer, though two windows see it', async () => {
    const h = harness()
    await h.host.start()
    h.host.setVisible(false)
    const other = h.backend.addSession({ cwd: '/home/you/project', title: 'Run the build', running: true })
    await h.host.reloadSessions()
    const eventId = h.backend.askApproval(other, 'npm run build')
    await until(() => h.notifications.length === 1, 'told here')
    expect(h.memory.get('fieldbook.notified')).toContain(`${other}:needs:${eventId}`)
    // Another window already told the next one: this window does not.
    h.backend.requestGone(eventId)
    const next = `event-${Number(eventId.split('-')[1]) + 2}`
    h.memory.set('fieldbook.notified', JSON.stringify([`${other}:needs:${next}`]))
    h.backend.askApproval(other, 'npm test')
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(h.notifications).toHaveLength(1)
    await h.host.dispose()
  })

  it('tells each turn that ends, though dsh\'s time for the session did not move; and once though two windows see it', async () => {
    const h = harness()
    await h.host.start()
    h.host.setVisible(false)
    await h.host.send('Hello.', [])
    await until(() => h.notifications.length === 1, 'the first')
    await h.host.send('Again.', [])
    await until(() => h.notifications.length === 2, 'the second')
    // Another session, whose turns end with no new time from dsh.
    const other = h.backend.addSession({ cwd: '/home/you/project', title: 'Other', running: true })
    await h.host.reloadSessions()
    h.backend.touch(other, { running: false })
    await until(() => h.notifications.length === 3, 'its first')
    h.backend.touch(other, { running: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Another window told its second turn's end already: this one does not.
    const told = JSON.parse(h.memory.get('fieldbook.notified') ?? '[]') as string[]
    expect(told.at(-1)).toBe(`${other}:finished:0:1`)
    h.memory.set('fieldbook.notified', JSON.stringify([...told, `${other}:finished:0:2`]))
    h.backend.touch(other, { running: false })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.notifications).toHaveLength(3)
    // Its third is told.
    h.backend.touch(other, { running: true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    h.backend.touch(other, { running: false })
    await until(() => h.notifications.length === 4, 'its third')
    expect(h.notifications).toEqual(['Fieldbook finished: “Untitled session”', 'Fieldbook finished: “Untitled session”', 'Fieldbook finished: “Other”', 'Fieldbook finished: “Other”'])
    await h.host.dispose()
  })
})
