import { HybridTransaction, ResponseError } from "ynab"

import { api, debug, env, Key, Storage } from "../index"
import { log } from "../helpers/console"
import { requestsInLastHour, zeroDeleteAllowance } from "../helpers/requests"

function isAlreadyGone(err: unknown) {
	if (err instanceof ResponseError && err.response.status === 404) {
		return true
	}

	if (!err || typeof err !== `object`) {
		return false
	}

	const body = err as { id?: string; name?: string; error?: { id?: string; name?: string } }

	return body.id === `404` || body.error?.id === `404` || body.error?.name === `not_found`
}

/**
 * Delete a few cached rollover transactions whose amount is already 0.
 * Those rows do not change category balances, so they can wait.
 * Returns how many were deleted.
 */
export default async function deleteZeroRolloverTransactions() {
	if (debug) {
		return 0
	}

	const storage = await Storage
	const transactions =
		(await storage.getItem<HybridTransaction[]>(Key.rolloverTransactionsData)) ?? []
	const zeros = transactions.filter(
		(transaction) =>
			!transaction.deleted &&
			transaction.type !== `subtransaction` &&
			transaction.amount === 0
	)
	const allowance = zeroDeleteAllowance()

	if (zeros.length === 0 || allowance === 0) {
		return 0
	}

	const batch = zeros.slice(0, allowance)

	log(
		`Deleting ${batch.length} of ${zeros.length} zero-amount rollover transaction${
			zeros.length === 1 ? `` : `s`
		} (${requestsInLastHour()} requests in the last hour).`
	)

	const deleted = new Set<string>()

	for (const transaction of batch) {
		try {
			await api.transactions.deleteTransaction(env.budget, transaction.id)
			deleted.add(transaction.id)
		} catch (err) {
			if (isAlreadyGone(err)) {
				deleted.add(transaction.id)
				continue
			}

			if (deleted.size > 0) {
				await storage.setItem(
					Key.rolloverTransactionsData,
					transactions.filter((item) => !deleted.has(item.id))
				)
			}

			throw err
		}
	}

	await storage.setItem(
		Key.rolloverTransactionsData,
		transactions.filter((item) => !deleted.has(item.id))
	)
	log(
		`Done deleting ${deleted.size} zero-amount rollover transaction${
			deleted.size === 1 ? `` : `s`
		}.`
	)

	return deleted.size
}
