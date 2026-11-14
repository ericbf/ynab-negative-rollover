import storage from "node-persist"

/** YNAB allows 200 requests per access token per rolling hour. */
const HOURLY_LIMIT = 200

/**
 * Zero-amount deletes run only while recent usage is under this.
 * The rest of the hour stays available for a real apply.
 */
const COMFORTABLE_UNDER = 80

/** Leave this many requests under the hard cap even when usage is otherwise comfortable. */
const HARD_HEADROOM = 20

/** How many zero-amount transactions to delete on one pass. */
export const MAX_ZERO_DELETES_PER_RUN = 5

const HOUR_MS = 60 * 60 * 1000
const STORAGE_KEY = `ynabRequestTimestamps`

let timestamps: number[] = []
let ready = false
let writing: Promise<void> = Promise.resolve()

function prune(values: number[], now = Date.now()) {
	return values.filter((at) => now - at < HOUR_MS)
}

function persistSoon() {
	writing = writing
		.then(() => storage.setItem(STORAGE_KEY, prune(timestamps)))
		.then(
			() => undefined,
			() => undefined
		)
}

/** Remember requests already made in this process so a restart does not forget the hour. */
export async function loadRequestLog() {
	const stored = (await storage.getItem<number[]>(STORAGE_KEY)) ?? []

	timestamps = prune([...stored, ...timestamps])
	ready = true
	await storage.setItem(STORAGE_KEY, timestamps)
}

/** Count a YNAB API call toward the hourly limit. */
export function noteRequest() {
	timestamps = prune([...timestamps, Date.now()])

	if (ready) {
		persistSoon()
	}
}

/** Record each call to the YNAB API made through global fetch. */
export function installRequestCounter() {
	const originalFetch = globalThis.fetch.bind(globalThis)

	globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
		const url =
			typeof input === `string`
				? input
				: input instanceof URL
					? input.toString()
					: input.url

		if (url.includes(`ynab.com`)) {
			noteRequest()
		}

		return originalFetch(input, init)
	}) as typeof fetch
}

export function requestsInLastHour() {
	timestamps = prune(timestamps)

	return timestamps.length
}

/**
 * How many zero-amount deletes fit right now.
 * Returns 0 when this hour is no longer comfortable.
 */
export function zeroDeleteAllowance() {
	const used = requestsInLastHour()
	const untilComfortable = COMFORTABLE_UNDER - used
	const untilHard = HOURLY_LIMIT - HARD_HEADROOM - used

	if (untilComfortable <= 0 || untilHard <= 0) {
		return 0
	}

	return Math.min(MAX_ZERO_DELETES_PER_RUN, untilComfortable, untilHard)
}

export function isRateLimit(err: unknown) {
	if (!err || typeof err !== `object`) {
		return false
	}

	const body = err as { id?: string; name?: string; error?: { id?: string; name?: string } }

	return (
		body.id === `429` ||
		body.name === `too_many_requests` ||
		body.error?.id === `429` ||
		body.error?.name === `too_many_requests`
	)
}
