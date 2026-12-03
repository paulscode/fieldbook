import { describe, expect, it } from 'vitest'
import { describeFailure } from '../../src/host/errors.ts'

describe('failures in plain words', () => {
  it('says what a refused token means', () => {
    expect(describeFailure({ code: 'AUTH', message: 'HTTP 401', status: 401 })).toBe("The server no longer accepts this computer's token. It may have been revoked.")
    expect(describeFailure({ code: 'HTTP_403', message: 'forbidden', status: 403 })).toMatch(/^The server refused this computer's token from this address/)
  })

  it("says what the server's own limits mean", () => {
    expect(describeFailure({ code: 'RATE_LIMIT', message: 'too many', status: 429 })).toMatch(/requests at once/)
    expect(describeFailure({ code: 'SERVER', message: 'preset switch timed out', status: 503 })).toMatch(/switching presets/)
  })

  it("keeps dsh's own words for what it does not know", () => {
    expect(describeFailure({ code: 'WEIRD', message: 'Something odd', status: undefined })).toBe('Something odd')
    expect(describeFailure({ code: undefined, message: undefined, status: undefined })).toBe('The turn ended with an error.')
  })
})
