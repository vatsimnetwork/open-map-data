import {assertActive, type DataResult, type OpenMapDataState} from "../class.ts";
import {MapDatabase} from "./database.ts";
import {fetchDatafeed} from "./datafeed.ts";
import {OpenMapDataError} from "./error.ts";
import type {PositionDefinitionCompiled} from "shared/types";

export function getPositionsPrefixesMap(this: OpenMapDataState, positions?: DataResult['data']['positions']) {
    positions ??= this.localData?.data.positions

    if (!positions)
        throw new OpenMapDataError('Data is not defined in getPrefixesCache. You can pass it via parameter or set up dataGet')

    const map: Record<string, PositionDefinitionCompiled[]> = Object.create(null)

    for (const position of Object.values(positions)) {
        for (const prefix of position.prefixes) {
            const key = prefix.toUpperCase()
            map[key] ??= []
            map[key].push(position)
        }
    }

    return map;
}

export function init(this: OpenMapDataState, data?: DataResult): Promise<void> {
    if (this.init) return Promise.resolve()
    this.initPromise ??= initialize.call(this, data).finally(() => {
        this.initPromise = undefined
    })
    return this.initPromise
}

async function initialize(this: OpenMapDataState, data?: DataResult) {
    if (this.localConfig) {
        const {readFileSync} = await import("node:fs")
        assertActive(this)
        const dist = new URL("dist/", import.meta.resolve("internal/package.json"))
        data = {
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
        if (this.browserIDBCache && (data || !this.dataGet)) {
            try {
                const stored = await this.database.loadMap(data)
                assertActive(this)
                if (stored) {
                    this.dataGet = stored
                    data = undefined
                }
            } catch (error) {
                assertActive(this)
                if (!data) throw error
                console.error(error)
            }
        }
    }

    if (data) {
        this.localData = data
        const prefixes = getPositionsPrefixesMap.call(this)
        const divisions = Object.values(data.data.divisions)
        const countries = divisions.flatMap(division => division.countries ?? [])
        this.dataGet = {
            version: data.version,
            getCountries: () => countries,
            getAirport: key => data.airports[key],
            getAirports: () => Object.values(data.airports),
            getDivision: key => data.data.divisions[key],
            getDivisions: () => divisions,
            getPosition: key => data.data.positions[key],
            getPositions: () => Object.values(data.data.positions),
            getPositionsByPrefix: key => prefixes[key.toUpperCase()] ?? [],
            getSector: key => data.data.sectors[key],
            getSectors: () => Object.values(data.data.sectors),
            getVolume: key => data.volumes[key],
            getVolumes: () => Object.values(data.volumes),
        }
    }
    if (!this.dataGet) throw new OpenMapDataError('You must define at least one source for Open Map Data')

    const options = this.autoFetchDatafeed
    const interval = (typeof options === 'object' ? options.interval : undefined) ?? 5000
    if (!Number.isInteger(interval) || interval < 1 || interval > 2147483647) {
        throw new OpenMapDataError('Invalid autoFetchDatafeed.interval')
    }

    await fetchDatafeed.call(this)
    assertActive(this)
    this.init = true
    this.datafeedInterval = setInterval(() => {
        if (!this.datafeedRequest) fetchDatafeed.call(this).catch(console.error)
    }, interval)
}
