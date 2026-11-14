declare module "node-persist" {
	interface InitOptions {
		dir?: string
		stringify?: (typeof JSON)["stringify"]
		parse?: (typeof JSON)["parse"]
		encoding?: string
		logging?: boolean | (() => void)
		ttl?: boolean
		expiredInterval?: number
		forgiveParseErrors?: boolean
	}

	interface SetOptions {
		ttl?: number | Date
	}

	interface LocalStorage {
		init(options?: InitOptions): Promise<void>
		getItem<T = any>(key: string): Promise<T | undefined>
		setItem<T = any>(key: string, value: T, options?: SetOptions): Promise<void>
		updateItem<T = any>(key: string, value: T, options?: SetOptions): Promise<void>
		removeItem(key: string): Promise<void>
		clear(): Promise<void>
		values<T = any>(): Promise<T[]>
		valuesWithKeyMatch<T = any>(keyMatch: string | RegExp): Promise<T[]>
		keys(): Promise<string[]>
		length(): Promise<number>
	}

	function create(options?: InitOptions): LocalStorage
	function init(options?: InitOptions): Promise<void>
	function getItem<T = any>(key: string): Promise<T | undefined>
	function setItem<T = any>(key: string, value: T, options?: SetOptions): Promise<void>
	function updateItem<T = any>(key: string, value: T, options?: SetOptions): Promise<void>
	function removeItem(key: string): Promise<void>
	function clear(): Promise<void>
	function values<T = any>(): Promise<T[]>
	function valuesWithKeyMatch<T = any>(keyMatch: string | RegExp): Promise<T[]>
	function keys(): Promise<string[]>
	function length(): Promise<number>

	const persist: LocalStorage

	export default persist
}
