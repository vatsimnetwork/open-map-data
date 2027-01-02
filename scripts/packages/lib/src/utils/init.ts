import {assertActive, type DataResult, type OpenMapDataState} from "../class.ts";
import {createMemoryStorage} from "./storage.ts";
import {MapDatabase} from "./database.ts";
import {fetchDatafeed, setDatafeed} from "./datafeed.ts";
import {OpenMapDataError} from "./error.ts";

/** Shares one initialization attempt across concurrent calls and allows a retry after failure. */
export function init(this: OpenMapDataState, data?: DataResult): Promise<void> {
    if (this.init) return Promise.resolve()
    this.initPromise ??= initialize.call(this, data).finally(() => {
        this.initPromise = undefined
    })
    return this.initPromise
}

/** Selects the map source, loads the first feed and starts polling. Only localConfig keeps the full map in memory. */
async function initialize(this: OpenMapDataState, data?: DataResult) {
    if (this.localConfig) {
        const {readFileSync} = await import("node:fs")
        assertActive(this)
        const dist = new URL("dist/", import.meta.resolve("internal/package.json"))
        this.localData = {
            version: Date.now().toString(),
            airports: JSON.parse(readFileSync(new URL("airports.json", dist), 'utf-8')),
            data: JSON.parse(readFileSync(new URL("data.json", dist), 'utf-8')),
            volumes: JSON.parse(readFileSync(new URL("volumes.json", dist), 'utf-8')),
        }
    } else if (this.dataFetchOptions && this.dataFetchOptions.autoUpdate !== false && typeof window === 'undefined') {
        throw new OpenMapDataError('Not implemented')
    }

    if (typeof window !== 'undefined' && (this.browserIDBCache || this.combinedOptions?.browserIDBCache)) {
        this.database ??= new MapDatabase()
        if (this.browserIDBCache && !this.localConfig && (data || !this.dataGet)) {
            try {
                const stored = await this.database.loadMap(data)
                assertActive(this)
                if (stored) {
                    if (this.dataGet?.getMapData) stored.getMapData = this.dataGet.getMapData.bind(this.dataGet)
                    this.dataGet = stored
                }
            } catch (error) {
                assertActive(this)
                if (!this.dataGet) throw error
                console.error(error)
            }
        }
    }

    if (this.localData) {
        const storage = createMemoryStorage(this.localData)
        if (this.dataGet?.getMapData) storage.getMapData = this.dataGet.getMapData.bind(this.dataGet)
        this.dataGet = storage
    }
    if (!this.dataGet) throw new OpenMapDataError('Provide dataGet, localConfig or browserIDBCache to load Open Map Data')

    const options = this.autoFetchDatafeed
    if (!options && !this.localDatafeed) {
        setDatafeed.call(this, {controllers: [], atis: []})
        this.init = true
        return
    }

    const interval = (typeof options === 'object' ? options.interval : undefined) ?? 5000
    if (!Number.isInteger(interval) || interval < 1 || interval > 2 ** 31 - 1) {
        throw new OpenMapDataError('Invalid autoFetchDatafeed.interval')
    }

    await fetchDatafeed.call(this)
    assertActive(this)
    this.init = true
    if (this.localDatafeed || (typeof options === 'object' && options.autoUpdate === false)) return
    this.datafeedInterval = setInterval(() => {
        if (!this.datafeedRequest) fetchDatafeed.call(this).catch(console.error)
    }, interval)
}
