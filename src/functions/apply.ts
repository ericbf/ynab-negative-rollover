import {
	HybridTransaction,
	MonthDetail,
	PatchTransactionsWrapper,
	PostTransactionsWrapper,
	ResponseError,
	SaveScheduledTransaction,
	ScheduledTransactionDetail,
	ScheduledTransactionFrequency,
	TransactionClearedStatus
} from "ynab"

import areEqual from "fast-ts-helpers/areEqual"
import tuple from "fast-ts-helpers/tuple"

import { api, debug, Key, env, Storage } from "../index"
import { error, log } from "../helpers/console"
import formatMoney from "../helpers/functions"
import deleteZeroRolloverTransactions from "./delete-zeros"

/** Memo that marks a transaction holding back money for scheduled spending. */
const FUTURE_SPENT_OFFSET_MEMO = `Future spending offset`

/** Apply the rollover transactions and offsets.  */
export default async function apply() {
	// * Get the cached IDs
	const storage = await Storage

	const rolloverAccountId = await storage
		.getItem<string>(Key.rolloverAccountId)
		.then(async (id) => {
			if (id) {
				return id
			}

			const accounts = await api.accounts.getAccounts(env.budget)
			const account = accounts.data.accounts.find((a) => a.name === env.rolloverAccount)

			if (!account) {
				throw new Error(
					`Rollover account was not found. Please create an account called "${env.rolloverAccount}".`
				)
			}

			const value = account.id

			await storage.setItem(Key.rolloverAccountId, value)

			return value
		})

	const rolloverPayeeId = await storage
		.getItem<string>(Key.rolloverPayeeId)
		.then(async (id) => {
			if (id) {
				return id
			}

			const payees = await api.payees.getPayees(env.budget)
			const payee = payees.data.payees.find((a) => a.name === env.rolloverPayee)

			if (!payee) {
				throw new Error(
					`Rollover payee was not found. Please create a payee called "${env.rolloverPayee}"`
				)
			}

			const value = payee.id

			await storage.setItem(Key.rolloverPayeeId, value)

			return value
		})

	const [
		paymentsGroupId,
		rolloverCategoryId,
		inflowsCategoryId,
		uncategorizedId,
		offsetGroupIds
	] = await storage
		.getItem(Key.paymentsRolloverAndInflowsGroupIds)
		.then<[string | undefined, string, string, string, string[]]>(async (ids) => {
			if (ids) {
				return ids
			}

			const groupsData = await api.categories.getCategories(env.budget)
			const groups = groupsData.data.category_groups

			const paymentsGroup = groups.find((g) => g.name === env.creditCardPayments)

			if (!paymentsGroup) {
				log(
					`Didn’t find a Credit Card Payments group. If you have credit card accounts set up and see this, please report this.`
				)
			}

			const rollover = groups.mappedFind(({ categories }) =>
				categories.find((category) => category.name === env.rolloverCategory)
			)

			if (!rollover) {
				throw new Error(
					`Rollover category was not found. Please create a budget category called "${env.rolloverCategory}".`
				)
			}

			const inflows = groups.mappedFind(({ categories }) =>
				categories.find((category) => category.name === env.inflowsCategory)
			)

			if (!inflows) {
				throw new Error(`Inflows category was not found. Please report this.`)
			}

			const uncategorized = groups.mappedFind(({ categories }) =>
				categories.find((category) => category.name === "Uncategorized")
			)

			if (!uncategorized) {
				throw new Error(`Uncategorized category was not found. Please report this.`)
			}

			const offsetGroups = groups.filter((g) => env.groupsToOffset.includes(g.name))

			const values = tuple(
				paymentsGroup?.id,
				rollover.id,
				inflows.id,
				uncategorized.id,
				offsetGroups.map(({ id }) => id)
			)

			await storage.setItem(Key.paymentsRolloverAndInflowsGroupIds, values)

			return values
		})

	if (
		!rolloverAccountId ||
		!rolloverPayeeId ||
		!rolloverCategoryId ||
		!inflowsCategoryId
	) {
		error(
			`Failed to fetch rollover account (${rolloverAccountId}),`,
			`rollover payee (${rolloverPayeeId}),`,
			`rollover category ID (${rolloverCategoryId}),`,
			`or inflows category ID (${inflowsCategoryId}).`,
			`Please clear the cache.`
		)

		process.exit(-1)
	}

	const cashAccountId = await storage
		.getItem<string>(Key.cashAccountId)
		.then(async (id) => {
			if (id) {
				return id
			}

			const accounts = await api.accounts.getAccounts(env.budget)
			const account = accounts.data.accounts.find((a) => a.name === env.cashAccount)

			if (!account) {
				throw new Error(
					`Cash account was not found. Please create an account called "${env.cashAccount}".`
				)
			}

			await storage.setItem(Key.cashAccountId, account.id)

			return account.id
		})

	const now = new Date()
	const currentMonthPadded = `0${now.getMonth() + 1}`.slice(-2)
	const currentMonth = `${now.getFullYear()}-${currentMonthPadded}-01`
	const today = formatIsoDate(now)
	const endOfCurrentMonth = formatIsoDate(
		new Date(now.getFullYear(), now.getMonth() + 1, 0)
	)

	const nextMonthDate = new Date(now.getFullYear(), now.getMonth() + 1, 1)
	const nextMonthPadded = `0${nextMonthDate.getMonth() + 1}`.slice(-2)
	const nextMonth = `${nextMonthDate.getFullYear()}-${nextMonthPadded}-01`

	// * Find changes since last run

	const {
		data: { months: changedMonths, server_knowledge: monthsKnowledge }
	} = await api.months.getPlanMonths(
		env.budget,
		await storage.getItem(Key.monthsKnowledge)
	)

	const months = (await storage.getItem<MonthDetail[]>(Key.monthsData)) ?? []

	if (changedMonths.length) {
		await Promise.all(
			changedMonths.map(async ({ month, deleted }) => {
				if (deleted) {
					months.findAndRemove(({ month: existing }) => month === existing)
				} else {
					const existing = months.find(
						({ month: existingMonth }) => month === existingMonth
					)
					const {
						data: { month: updated }
					} = await api.months.getPlanMonth(env.budget, month)

					if (existing) {
						Object.assign(existing, updated)
					} else {
						months.push(updated)
					}
				}
			})
		)

		months.sortBy(`month`).removeMatching((month) => {
			return (
				month.month > nextMonth ||
				areEqual(0, month.activity, month.budgeted, month.income, month.to_be_budgeted)
			)
		})

		await storage.setItem(Key.monthsData, months)
		await storage.setItem(Key.monthsKnowledge, monthsKnowledge)
	}

	const previousRolloverTransactionKnowledge = await storage.getItem(
		Key.rolloverTransactionsKnowledge
	)

	const {
		data: {
			transactions: changedRolloverTransactions,
			server_knowledge: rolloverTransactionsKnowledge
		}
	} = await api.transactions.getTransactionsByPayee(
		env.budget,
		rolloverPayeeId,
		env.startDate,
		undefined,
		undefined,
		typeof previousRolloverTransactionKnowledge === `number`
			? previousRolloverTransactionKnowledge
			: undefined
	)

	const rolloverTransactions =
		(await storage.getItem<HybridTransaction[]>(Key.rolloverTransactionsData)) ?? []

	if (changedRolloverTransactions.length > 0) {
		for (const updated of changedRolloverTransactions) {
			if (updated.deleted) {
				rolloverTransactions.findAndRemove(({ id }) => id === updated.id)
			} else {
				const existing = rolloverTransactions.find(({ id }) => id === updated.id)

				if (existing) {
					Object.assign(existing, updated)
				} else {
					rolloverTransactions.push(updated)
				}
			}
		}

		await storage.setItem(Key.rolloverTransactionsData, rolloverTransactions)

		if (rolloverTransactionsKnowledge != undefined) {
			await storage.setItem(
				Key.rolloverTransactionsKnowledge,
				rolloverTransactionsKnowledge
			)
		}
	}

	const rolloverByDateThenCategory: {
		[date: string]: { [categoryId: string]: HybridTransaction | undefined }
	} = {}

	for (const transaction of rolloverTransactions) {
		if (
			transaction.deleted ||
			transaction.type === `subtransaction` ||
			isFutureSpentOffset(transaction) ||
			!transaction.category_id
		) {
			continue
		}

		const byCategory = (rolloverByDateThenCategory[transaction.date] ??= {})
		const current = byCategory[transaction.category_id]

		// Prefer a non-zero transaction when a zero-amount duplicate is also cached.
		if (!current || (current.amount === 0 && transaction.amount !== 0)) {
			byCategory[transaction.category_id] = transaction
		}
	}

	const categoryMaps = months.map((m) => m.categories.indexBy(`id`))
	const monthIndexByMonth = new Map(months.map((month, index) => [month.month, index]))
	const categoryNameById = new Map<string, string>()
	const categoryGroupById = new Map<string, string>()

	for (const month of months) {
		for (const category of month.categories) {
			if (category.deleted) {
				continue
			}

			categoryNameById.set(category.id, category.name)
			categoryGroupById.set(category.id, category.category_group_id)
		}
	}

	const promises: Promise<any>[] = []
	const update: PatchTransactionsWrapper["transactions"] = []
	const create: NonNullable<PostTransactionsWrapper["transactions"]> = []
	const zeroedIds = new Set<string>()
	const removeScheduled: string[] = []
	const removedScheduledIds = new Set<string>()
	const createScheduled: SaveScheduledTransaction[] = []
	const updateScheduled: { id: string; transaction: SaveScheduledTransaction }[] = []

	/** Put a transaction into the bulk update with amount 0. The paced deleter removes it later. */
	function queueZero(transaction: { id: string; amount: number }) {
		if (
			transaction.amount === 0 ||
			zeroedIds.has(transaction.id) ||
			update.some((item) => item.id === transaction.id)
		) {
			return false
		}

		zeroedIds.add(transaction.id)
		update.push({
			id: transaction.id,
			amount: 0
		})

		return true
	}

	function queueScheduledRemoval(id: string) {
		if (removedScheduledIds.has(id)) {
			return false
		}

		removedScheduledIds.add(id)
		removeScheduled.push(id)

		return true
	}

	function adjustForTransactionDate(
		categoryId: string | null | undefined,
		date: string,
		delta: number
	) {
		if (!categoryId || delta === 0) {
			return
		}

		const monthIndex = monthIndexByMonth.get(`${date.slice(0, 7)}-01`)

		if (monthIndex === undefined) {
			return
		}

		adjustBalance(categoryId, monthIndex, delta)
	}

	/**
	 * Scheduled transactions do not reduce Available until YNAB enters them.
	 * For the current month only, hold each category’s still-uncovered outflows
	 * with a transaction in the rollover account on the first. An equal inflow
	 * is scheduled in the cash account on the last day of the month.
	 *
	 * On the last day, nothing in the month is still scheduled after today, so
	 * both sides are deleted. If a category’s uncovered amount falls to zero
	 * earlier, both sides for that category are deleted then.
	 *
	 * A scheduled inflow only covers outflows dated after it. The hold is never
	 * an inflow.
	 */
	{
		const {
			data: { scheduled_transactions: scheduledTransactions }
		} = await api.scheduledTransactions.getScheduledTransactions(env.budget)

		const futureEventsByCategory = new Map<string, ScheduledOccurrence[]>()
		const scheduledOffsets: ScheduledTransactionDetail[] = []

		const addScheduledOccurrence = (
			categoryId: string | null | undefined,
			occurrence: ScheduledOccurrence
		) => {
			if (!categoryId || occurrence.amount === 0 || !categoryNameById.has(categoryId)) {
				return
			}

			if (
				categoryId === inflowsCategoryId ||
				categoryId === rolloverCategoryId ||
				categoryId === uncategorizedId
			) {
				return
			}

			const groupId = categoryGroupById.get(categoryId)

			if (paymentsGroupId && groupId === paymentsGroupId) {
				return
			}

			const events = futureEventsByCategory.get(categoryId) ?? []

			events.push(occurrence)
			futureEventsByCategory.set(categoryId, events)
		}

		for (const scheduled of scheduledTransactions) {
			if (scheduled.deleted) {
				continue
			}

			if (isFutureSpentOffset(scheduled)) {
				scheduledOffsets.push(scheduled)
				continue
			}

			if (scheduled.account_id === rolloverAccountId) {
				continue
			}

			const occurrences = (amount: number) =>
				scheduledOccurrences(
					scheduled.date_next,
					scheduled.frequency,
					amount,
					today,
					nextMonth
				)

			if ((scheduled.subtransactions?.length ?? 0) > 0) {
				for (const sub of scheduled.subtransactions) {
					if (sub.deleted || sub.transfer_account_id) {
						continue
					}

					for (const occurrence of occurrences(sub.amount)) {
						addScheduledOccurrence(sub.category_id, occurrence)
					}
				}
			} else if (!scheduled.transfer_account_id) {
				for (const occurrence of occurrences(scheduled.amount)) {
					addScheduledOccurrence(scheduled.category_id, occurrence)
				}
			}
		}

		const realOffsets = rolloverTransactions.filter(
			(transaction) =>
				!transaction.deleted &&
				transaction.type !== `subtransaction` &&
				isFutureSpentOffset(transaction)
		)
		const realOffsetsByCategory = realOffsets.groupBy(`category_id`)
		const offsetCategoryIds = new Set<string>([
			...futureEventsByCategory.keys(),
			...realOffsets.flatMap((transaction) =>
				transaction.category_id ? [transaction.category_id] : []
			),
			...scheduledOffsets.flatMap((transaction) =>
				transaction.category_id ? [transaction.category_id] : []
			)
		])

		const categoryLabel = (categoryId: string | null | undefined) =>
			(categoryId && categoryNameById.get(categoryId)) || categoryId || `unknown category`

		function discardRealOffset(transaction: HybridTransaction) {
			// An amount of 0 does not affect the category. Those rows are deleted later, a few at a time.
			if (!queueZero(transaction)) {
				return
			}

			adjustForTransactionDate(
				transaction.category_id,
				transaction.date,
				-transaction.amount
			)

			log(
				`Zeroing future spent offset of ${formatMoney(
					transaction.amount
				)} for ${categoryLabel(transaction.category_id)} on ${transaction.date}`
			)
		}

		function stageRealOffset(
			date: string,
			categoryId: string,
			amount: number,
			existingOnes: HybridTransaction[]
		) {
			const [existing, ...extras] = existingOnes

			for (const extra of extras) {
				discardRealOffset(extra)
			}

			const transaction = {
				account_id: rolloverAccountId,
				category_id: categoryId,
				amount,
				approved: true,
				cleared: TransactionClearedStatus.Cleared,
				date,
				payee_id: rolloverPayeeId,
				memo: FUTURE_SPENT_OFFSET_MEMO
			}
			const categoryName = categoryLabel(categoryId)

			if (existing) {
				const unchanged =
					existing.amount === amount &&
					existing.date === date &&
					existing.category_id === categoryId &&
					existing.account_id === rolloverAccountId &&
					existing.payee_id === rolloverPayeeId &&
					existing.memo === FUTURE_SPENT_OFFSET_MEMO

				if (unchanged) {
					return
				}

				log(
					`Updating future spent offset for ${categoryName} on ${date} by ${formatMoney(
						existing.amount - amount
					)} to ${formatMoney(amount)}`
				)

				adjustForTransactionDate(categoryId, date, amount - existing.amount)
				update.push({
					id: existing.id,
					...transaction
				})

				return
			}

			if (amount === 0) {
				return
			}

			log(
				`Adding future spent offset of ${formatMoney(
					amount
				)} for ${categoryName} on ${date}`
			)

			adjustForTransactionDate(categoryId, date, amount)
			create.push(transaction)
		}

		function stageScheduledOffset(
			date: string,
			categoryId: string,
			amount: number,
			existingOnes: ScheduledTransactionDetail[]
		) {
			const matches = (transaction: ScheduledTransactionDetail) =>
				transaction.amount === amount &&
				transaction.date_next === date &&
				transaction.category_id === categoryId &&
				transaction.account_id === cashAccountId &&
				transaction.payee_id === rolloverPayeeId &&
				transaction.memo === FUTURE_SPENT_OFFSET_MEMO &&
				transaction.frequency === `never`
			const matchIndex = existingOnes.findIndex(matches)
			const ordered =
				matchIndex >= 0
					? [
							existingOnes[matchIndex]!,
							...existingOnes.filter((_, index) => index !== matchIndex)
						]
					: existingOnes
			const [existing, ...extras] = ordered

			for (const extra of extras) {
				if (queueScheduledRemoval(extra.id)) {
					log(
						`Deleting scheduled future spending offset for ${categoryLabel(
							extra.category_id
						)} on ${extra.date_next}`
					)
				}
			}

			const transaction: SaveScheduledTransaction = {
				account_id: cashAccountId,
				category_id: categoryId,
				amount,
				date,
				payee_id: rolloverPayeeId,
				memo: FUTURE_SPENT_OFFSET_MEMO,
				frequency: `never`
			}
			const categoryName = categoryLabel(categoryId)

			if (existing) {
				if (matches(existing)) {
					return
				}

				log(
					`Updating scheduled future spending offset for ${categoryName} on ${date} by ${formatMoney(
						existing.amount - amount
					)} to ${formatMoney(amount)}`
				)
				updateScheduled.push({ id: existing.id, transaction })

				return
			}

			if (amount === 0) {
				return
			}

			log(
				`Adding scheduled future spending offset of ${formatMoney(
					amount
				)} for ${categoryName} on ${date}`
			)
			createScheduled.push(transaction)
		}

		for (const transaction of realOffsets) {
			if (!transaction.category_id) {
				discardRealOffset(transaction)
			}
		}

		for (const transaction of scheduledOffsets) {
			if (!transaction.category_id) {
				if (queueScheduledRemoval(transaction.id)) {
					log(`Deleting future spent offset scheduled on ${transaction.date_next}`)
				}
			}
		}

		for (const categoryId of offsetCategoryIds) {
			const desired =
				endOfCurrentMonth > today
					? futureSpendingOffset(futureEventsByCategory.get(categoryId) ?? [])
					: 0
			const reals = realOffsetsByCategory[categoryId] ?? []
			const scheduledForCategory = scheduledOffsets.filter(
				(transaction) => transaction.category_id === categoryId
			)
			const outsideMonth = reals.filter(
				(transaction) => transaction.date < currentMonth || transaction.date >= nextMonth
			)

			for (const transaction of outsideMonth) {
				discardRealOffset(transaction)
			}

			const inMonth = reals.filter(
				(transaction) => transaction.date >= currentMonth && transaction.date < nextMonth
			)

			if (desired === 0) {
				for (const transaction of inMonth) {
					discardRealOffset(transaction)
				}

				for (const transaction of scheduledForCategory) {
					if (queueScheduledRemoval(transaction.id)) {
						log(
							`Deleting scheduled future spending offset for ${categoryLabel(
								categoryId
							)} on ${transaction.date_next}`
						)
					}
				}

				continue
			}

			const reversalAmount = -desired
			const startCandidates = inMonth.filter(
				(transaction) => transaction.date === currentMonth && transaction.amount <= 0
			)
			const reversalReals = inMonth.filter(
				(transaction) => transaction.date !== currentMonth || transaction.amount > 0
			)

			stageRealOffset(currentMonth, categoryId, desired, startCandidates)

			for (const transaction of reversalReals) {
				discardRealOffset(transaction)
			}

			stageScheduledOffset(
				endOfCurrentMonth,
				categoryId,
				reversalAmount,
				scheduledForCategory
			)
		}
	}

	for (const [i, month] of months.entries()) {
		/** The categories for the month currently being processed, by ID. */
		const categoryMap = categoryMaps[i]!

		/**
		 * The amount to be offset in the single offset rollover transaction amount (a positive transaction of the same magnitude as the sum of the negative rollover transactions, such that the total amount available is not changed).
		 */
		let rolloverTransactionOffsetAmount = 0
		/**
		 * The amount that needs to be offset from the unbudgeted categories.
		 */
		let totalUnbudgetedAmount = 0

		/**
		 * The categories for the month before the one currently being processed, by ID.
		 */
		const lastMonthsCategories = categoryMaps[i - 1]

		for (const category of month.categories) {
			/**
			 * The amount that YNAB rolled over from the previous month.
			 *
			 * * YNAB rolls over only positive balances, so that's what we capture here.
			 */
			const balanceFromLastMonth = Math.min(
				lastMonthsCategories?.[category.id]?.balance ?? 0,
				0
			)

			// * Let's not process transactions from inflows, calculation, or uncategorized
			if (
				[inflowsCategoryId, rolloverCategoryId, uncategorizedId].includes(category.id) ||
				[category.category_group_id, category.original_category_group_id].includes(
					paymentsGroupId
				)
			) {
				continue
			}

			// * For months before or equal to the current month
			if (month.month <= currentMonth) {
				/** The existing rollover transaction for the month being processed. */
				const existing = rolloverByDateThenCategory[month.month]?.[category.id]
				/**
				 * Balance from the last month does not equal the existing rollover transaction's amount, or if no such existing transaction exists, it is not non-zero.
				 */
				const needsUpdate = balanceFromLastMonth !== (existing?.amount ?? 0)

				// * We keep the total offset up to date. If we rolled over a positive balance in a category, we have to account for that in the total offset amount.
				rolloverTransactionOffsetAmount -= balanceFromLastMonth

				if (balanceFromLastMonth === 0) {
					if (existing && queueZero(existing)) {
						log(`Zeroing adjustment for ${category.name} in ${month.month}`)

						adjustBalance(category.id, i, -existing.amount)
					}
				} else if (needsUpdate) {
					// * Some deduplication of the log strings.
					const [verb, preposition] = existing
						? [`Updating`, `by ${formatMoney(existing.amount - balanceFromLastMonth)} to`]
						: [`Adding`, `of`]

					log(
						`${verb} adjustment for ${category.name} ${preposition} ${formatMoney(
							balanceFromLastMonth
						)} in ${month.month}`
					)

					const transaction = {
						account_id: rolloverAccountId,
						category_id: category.id,
						amount: balanceFromLastMonth,
						approved: true,
						cleared: TransactionClearedStatus.Cleared,
						date: month.month,
						payee_id: rolloverPayeeId
					}

					if (existing) {
						adjustBalance(category.id, i, balanceFromLastMonth - existing.amount)

						update.push({
							id: existing.id,
							...transaction
						})
					} else {
						adjustBalance(category.id, i, balanceFromLastMonth)

						create.push(transaction)
					}
				}
			}

			if (
				[category.category_group_id, category.original_category_group_id!].some((id) =>
					offsetGroupIds.includes(id)
				)
			) {
				// Category is inside the offset groups
				if (month.month <= currentMonth) {
					if (category.balance < 0) {
						totalUnbudgetedAmount -= category.balance
					}
				}
			}
		}

		if (month.month <= currentMonth) {
			const existingRollover =
				rolloverByDateThenCategory[month.month]?.[rolloverCategoryId]

			const transactionNeedsUpdate =
				rolloverTransactionOffsetAmount !== (existingRollover?.amount ?? 0)
			const balanceNeedsUpdate =
				transactionNeedsUpdate ||
				totalUnbudgetedAmount !== categoryMap[rolloverCategoryId]?.balance

			if (rolloverTransactionOffsetAmount === 0) {
				if (existingRollover && queueZero(existingRollover)) {
					log(`Zeroing rollover offset transaction in ${month.month}`)

					adjustBalance(rolloverCategoryId, i, -existingRollover.amount)
				}
			} else if (transactionNeedsUpdate) {
				const rolloverTransaction = {
					account_id: rolloverAccountId,
					category_id: rolloverCategoryId,
					amount: rolloverTransactionOffsetAmount,
					approved: true,
					cleared: TransactionClearedStatus.Cleared,
					date: month.month,
					payee_id: rolloverPayeeId
				}
				const verb = existingRollover ? `Updating` : `Adding`
				const preposition = existingRollover
					? `by ${formatMoney(
							existingRollover.amount - rolloverTransactionOffsetAmount
						)} to`
					: `of`

				log(
					`${verb} rollover offset transaction ${preposition} ${formatMoney(
						rolloverTransactionOffsetAmount
					)} in ${month.month}`
				)

				if (existingRollover) {
					adjustBalance(
						rolloverCategoryId,
						i,
						rolloverTransaction.amount - existingRollover.amount
					)

					update.push({
						id: existingRollover.id,
						...rolloverTransaction
					})
				} else {
					adjustBalance(rolloverCategoryId, i, rolloverTransaction.amount)

					create.push(rolloverTransaction)
				}
			}

			if (balanceNeedsUpdate) {
				const { id, balance, budgeted } = categoryMap?.[rolloverCategoryId]!
				const desiredBudgeted = totalUnbudgetedAmount - (balance - budgeted)

				const delta = desiredBudgeted - budgeted

				log(
					`Updating rollover offset budgeted in ${month.month} by ${formatMoney(
						delta
					)} (from ${formatMoney(budgeted)} to ${formatMoney(
						desiredBudgeted
					)} for a balance of ${formatMoney(totalUnbudgetedAmount)})`
				)

				adjustBalance(id, i, delta)

				if (!debug) {
					promises.push(
						api.categories.updateMonthCategory(env.budget, month.month, id, {
							category: {
								budgeted: desiredBudgeted
							}
						})
					)
				}
			}
		}
	}

	if (create.length > 0) {
		log(
			`Creating ${create.length} rollover transaction${create.length === 1 ? `` : `s`}.`
		)

		if (!debug) {
			promises.push(
				api.transactions
					.createTransactions(env.budget, {
						transactions: create
					})
					.then(() => log(`Done creating.`))
			)
		}
	}

	if (update.length > 0) {
		const zeroing = update.filter((item) => zeroedIds.has(item.id ?? ``)).length
		const changing = update.length - zeroing

		if (zeroing > 0) {
			log(
				`Zeroing ${zeroing} rollover transaction${zeroing === 1 ? `` : `s`} in the bulk update.`
			)
		}

		if (changing > 0) {
			log(`Updating ${changing} rollover transaction${changing === 1 ? `` : `s`}.`)
		}

		if (!debug) {
			promises.push(
				api.transactions
					.updateTransactions(env.budget, {
						transactions: update
					})
					.then(() => {
						for (const item of update) {
							const cached = rolloverTransactions.find(({ id }) => id === item.id)

							if (cached && typeof item.amount === `number`) {
								cached.amount = item.amount
							}
						}

						return storage.setItem(Key.rolloverTransactionsData, rolloverTransactions)
					})
					.then(() => log(`Done updating.`))
			)
		}
	}

	if (removeScheduled.length > 0) {
		log(
			`Deleting ${removeScheduled.length} scheduled future spent offset${
				removeScheduled.length === 1 ? `` : `s`
			}.`
		)

		if (!debug) {
			// Remove these before creating or updating, so a replaced offset is not entered twice.
			await Promise.all(removeScheduled.map((id) => deleteScheduledTransaction(id)))
			log(`Done deleting scheduled offsets.`)
		}
	}

	if (updateScheduled.length > 0) {
		log(
			`Updating ${updateScheduled.length} scheduled future spending offset${
				updateScheduled.length === 1 ? `` : `s`
			}.`
		)

		if (!debug) {
			await Promise.all(
				updateScheduled.map(({ id, transaction }) =>
					api.scheduledTransactions.updateScheduledTransaction(env.budget, id, {
						scheduled_transaction: transaction
					})
				)
			)
			log(`Done updating scheduled offsets.`)
		}
	}

	if (createScheduled.length > 0) {
		log(
			`Creating ${createScheduled.length} scheduled future spending offset${
				createScheduled.length === 1 ? `` : `s`
			}.`
		)

		if (!debug) {
			await Promise.all(
				createScheduled.map((scheduled_transaction) =>
					api.scheduledTransactions.createScheduledTransaction(env.budget, {
						scheduled_transaction
					})
				)
			)
			log(`Done creating scheduled offsets.`)
		}
	}

	await Promise.all(promises)
	await deleteZeroRolloverTransactions()

	log(`All done.`)

	function adjustBalance(category: string, inMonth: number, byAmount: number) {
		if (byAmount === 0 || inMonth >= months.length) {
			return
		}

		const month = categoryMaps[inMonth]?.[category]

		if (!month) {
			return
		}

		let impactToNextMonth =
			month.balance > 0
				? Math.max(byAmount, -month.balance)
				: Math.max(0, month.balance + byAmount)

		month.balance += byAmount

		adjustBalance(category, inMonth + 1, impactToNextMonth)
	}
}

interface ScheduledOccurrence {
	date: string
	amount: number
}

function isFutureSpentOffset(transaction: { memo?: string | null }) {
	return transaction.memo === FUTURE_SPENT_OFFSET_MEMO
}

function formatIsoDate(date: Date) {
	const month = `0${date.getMonth() + 1}`.slice(-2)
	const day = `0${date.getDate()}`.slice(-2)

	return `${date.getFullYear()}-${month}-${day}`
}

function parseIsoDate(iso: string) {
	const [year, month, day] = iso.split(`-`).map((part) => Number(part))

	return new Date(year!, (month ?? 1) - 1, day ?? 1)
}

function addDays(iso: string, days: number) {
	const date = parseIsoDate(iso)

	date.setDate(date.getDate() + days)

	return formatIsoDate(date)
}

function addMonths(iso: string, count: number) {
	const date = parseIsoDate(iso)
	const day = date.getDate()

	date.setDate(1)
	date.setMonth(date.getMonth() + count)

	const lastDay = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()

	date.setDate(Math.min(day, lastDay))

	return formatIsoDate(date)
}

function nextScheduledDate(iso: string, frequency: ScheduledTransactionFrequency) {
	switch (frequency) {
		case `never`:
			return undefined
		case `daily`:
			return addDays(iso, 1)
		case `weekly`:
			return addDays(iso, 7)
		case `everyOtherWeek`:
			return addDays(iso, 14)
		case `twiceAMonth`:
			return addDays(iso, 15)
		case `every4Weeks`:
			return addDays(iso, 28)
		case `monthly`:
			return addMonths(iso, 1)
		case `everyOtherMonth`:
			return addMonths(iso, 2)
		case `every3Months`:
			return addMonths(iso, 3)
		case `every4Months`:
			return addMonths(iso, 4)
		case `twiceAYear`:
			return addMonths(iso, 6)
		case `yearly`:
			return addMonths(iso, 12)
		case `everyOtherYear`:
			return addMonths(iso, 24)
		default:
			return undefined
	}
}

/** Occurrences strictly after `afterDate` and before `beforeDate`. */
function scheduledOccurrences(
	dateNext: string,
	frequency: ScheduledTransactionFrequency,
	amount: number,
	afterDate: string,
	beforeDate: string
) {
	const occurrences: ScheduledOccurrence[] = []
	let date = dateNext

	for (let guard = 0; guard < 400 && date < beforeDate; guard += 1) {
		if (date > afterDate && amount !== 0) {
			occurrences.push({ date, amount })
		}

		const next = nextScheduledDate(date, frequency)

		if (!next || next <= date) {
			break
		}

		date = next
	}

	return occurrences
}

/**
 * Outflow still uncovered after scheduled inflows are applied to later outflows.
 * The result is never positive. An inflow does not cover an outflow on the same day.
 */
function futureSpendingOffset(events: ScheduledOccurrence[]) {
	const sorted = [...events].sort((lhs, rhs) =>
		lhs.date < rhs.date ? -1 : lhs.date > rhs.date ? 1 : lhs.amount - rhs.amount
	)
	let uncovered = 0
	let pendingIncome = 0

	for (const event of sorted) {
		if (event.amount < 0) {
			let remaining = event.amount

			if (pendingIncome > 0) {
				const covered = Math.min(pendingIncome, -remaining)

				pendingIncome -= covered
				remaining += covered
			}

			uncovered += remaining
		} else if (event.amount > 0) {
			pendingIncome += event.amount
		}
	}

	return Math.min(uncovered, 0)
}

async function deleteScheduledTransaction(id: string) {
	try {
		await api.scheduledTransactions.deleteScheduledTransaction(env.budget, id)
	} catch (err) {
		// YNAB may already have entered the scheduled transaction.
		if (err instanceof ResponseError && err.response.status === 404) {
			return
		}

		throw err
	}
}
