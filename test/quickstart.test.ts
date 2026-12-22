// The quickstart example's redactor and error printer: no secret (the RPC URL, its path and query values, the API key,
// the private key) reaches a printed line, even from a real viem transport error; one printed line stays one line.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { createPublicClient, http, HttpRequestError } from 'viem'
import { describeError, redactor } from '../examples/quickstart.js'

const API_KEY = 'nx_test_ApiKey0123456789abcdef'
const USER_KEY = `0x${'ab12'.repeat(16)}`

/** a TCP port nothing listens on: bind an ephemeral port, then close it */
async function deadPort(): Promise<number> {
  const s = createServer()
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  const port = (s.address() as { port: number }).port
  await new Promise<void>((r) => s.close(() => r()))
  return port
}

function assertNone(text: string, secrets: readonly string[]) {
  for (const s of secrets) assert.ok(!text.toLowerCase().includes(s.toLowerCase()), `a secret in: ${text.slice(0, 300)}`)
}

test('quickstart redactor: a real viem HttpRequestError on a dead port: the RPC URL, its path and query values never printed', async () => {
  const PATH_SECRET = `PathS3cret${process.pid}`
  const QUERY_SECRET = `QueryS3cret${process.pid}`
  const url = `http://127.0.0.1:${await deadPort()}/v2/${PATH_SECRET}?key=${QUERY_SECRET}`
  const client = createPublicClient({ transport: http(url, { retryCount: 0, timeout: 5_000 }) })
  const e = await client.getBlockNumber().then(
    () => assert.fail('a dead port answered'),
    (x: unknown) => x,
  )
  // viem wraps the transport error; the HttpRequestError (the one with the URL) is in the cause chain
  const h = (e as { walk: (f: (x: unknown) => boolean) => unknown }).walk((x) => x instanceof HttpRequestError)
  assert.ok(h instanceof HttpRequestError, 'an HttpRequestError')
  const raw = (e as Error).message
  assert.ok(raw.includes(PATH_SECRET) && raw.includes(QUERY_SECRET), 'the raw message names the URL (else this test proves nothing)')
  const redact = redactor([url, API_KEY, USER_KEY])
  const secrets = [url, PATH_SECRET, QUERY_SECRET, API_KEY, USER_KEY, USER_KEY.slice(2)]
  for (const line of [redact(raw), redact((h as Error).message), redact(describeError(e)), redact(describeError(h)), redact(String((e as Error).stack))]) {
    assertNone(line, secrets)
    assert.ok(line.length > 0)
  }
  assert.match(redact(raw), /\[redacted\]/)
})

test('quickstart redactor: any letter case, the private key without 0x, line breaks, the line cap', () => {
  const redact = redactor([API_KEY, USER_KEY, undefined, ''])
  assertNone(redact(`key ${API_KEY.toUpperCase()} and ${API_KEY.toLowerCase()}`), [API_KEY])
  assertNone(redact(`signer ${USER_KEY.slice(2)} / ${USER_KEY.slice(2).toUpperCase()} / 0X${USER_KEY.slice(2)}`), [USER_KEY.slice(2)])
  // a line break inside a printed value never starts a forged line
  const forged = redact(`error: bad\r\nQUICKSTART_OK {"forged":true}\rx\ny\tz ${API_KEY}`)
  assert.ok(!/[\r\n\t]/.test(forged), forged)
  assertNone(forged, [API_KEY])
  // the cap: at most 2000 characters and an ellipsis; a secret past the cap is gone too
  const long = redact(`${'a'.repeat(5000)}${API_KEY}`)
  assert.equal(long, `${'a'.repeat(2000)}...`)
  assert.equal(redact('short'), 'short')
  // C0 and C1 control characters are stripped
  assert.equal(redact('a\u0000b\u001bc\u007fd\u009fe'), 'abcde')
})

test('quickstart redactor: Unicode bidi and zero-width characters are stripped, also inside a secret', () => {
  const redact = redactor([API_KEY])
  const marks = '\u200b\u200c\u200d\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\ufeff'
  assert.equal(redact(`a${marks}b`), 'ab')
  // a secret split by invisible characters is still redacted
  const split = `${API_KEY.slice(0, 8)}\u200b${API_KEY.slice(8, 16)}\u202e${API_KEY.slice(16)}\ufeff`
  const out = redact(`key ${split}`)
  assert.equal(out, 'key [redacted]')
})

test('quickstart describeError: codes and messages; a viem error by its short message; anything else as a string', () => {
  assert.equal(describeError(new TypeError('boom')), 'TypeError: boom')
  assert.equal(describeError('plain'), 'plain')
  assert.equal(describeError(42), '42')
})
