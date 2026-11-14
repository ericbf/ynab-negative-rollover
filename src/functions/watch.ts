import { PlanDetail } from "ynab"

import { api, env, Key, Storage } from "../index"
import { log } from "../helpers/console"
import { isRateLimit } from "../helpers/requests"
import apply from "./apply"
import deleteZeroRolloverTransactions from "./delete-zeros"

/** How long to wait after a 429 before the next change check. */
const RATE_LIMIT_PAUSE_MS = 15 * 60 * 1000

let pauseUntil = 0

function planHasRelevantChanges(plan: PlanDetail) {
	return Boolean(
		plan.months?.length ||
			plan.transactions?.length ||
			plan.subtransactions?.length ||
			plan.scheduled_transactions?.length ||
			plan.scheduled_subtransactions?.length
	)
}

/**
 * One plan delta per tick. Apply only when that delta contains budget data.
 * Then delete a few zero-amount rollover transactions if the hour still has room.
 */
export default async function watch() {
	if (Date.now() < pauseUntil) {
		return
	}

	try {
		await tick()
	} catch (err) {
		if (!isRateLimit(err)) {
			throw err
		}

		pauseUntil = Date.now() + RATE_LIMIT_PAUSE_MS
		log(`YNAB rate limit reached. Pausing change checks for 15 minutes.`)
	}
}

async function tick() {
	const storage = await Storage
	const knowledge = await storage.getItem<number>(Key.planKnowledge)

	if (typeof knowledge !== `number`) {
		await apply()

		const seeded = await api.plans.getPlanById(env.budget)

		await storage.setItem(Key.planKnowledge, seeded.data.server_knowledge)
		log(`Saved a plan cursor for later change checks.`)

		return
	}

	const { data } = await api.plans.getPlanById(env.budget, knowledge)

	if (!planHasRelevantChanges(data.plan)) {
		const removed = await deleteZeroRolloverTransactions()

		if (removed > 0) {
			const after = await api.plans.getPlanById(env.budget, data.server_knowledge)

			await storage.setItem(Key.planKnowledge, after.data.server_knowledge)
		} else {
			await storage.setItem(Key.planKnowledge, data.server_knowledge)
		}

		return
	}

	log(`Plan changed. Applying rollovers.`)
	await apply()

	const after = await api.plans.getPlanById(env.budget, knowledge)

	await storage.setItem(Key.planKnowledge, after.data.server_knowledge)
}
