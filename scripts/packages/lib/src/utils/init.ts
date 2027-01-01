import {assertActive, type DataResult, type OpenMapDataState} from "../class.ts";
import {basePrefix} from "./callsign.ts";
import {MapDatabase} from "./database.ts";
import {fetchDatafeed} from "./datafeed.ts";
import {OpenMapDataError} from "./error.ts";
import type {AirportCompiled, PositionDefinitionCompiled} from "shared/types";

/** Groups positions by the part of the prefix before the first underscore. BOS and BOS_11 both belong to the BOS group. */
export function getPositionsPrefixesMap(this: OpenMapDataState, positions?: DataResult['data']['positions']) {
    positions ??= this.localData?.data.positions

    if (!positions)
        throw new OpenMapDataError('Data is not defined in getPrefixesCache. You can pass it via parameter or set up dataGet')

    const map: Record<string, PositionDefinitionCompiled[]> = Object.create(null)

    for (const position of Object.values(positions)) {
        const keys = new Set(position.prefixes.map(basePrefix))
        for (const key of keys) {
            map[key] ??= []
            map[key].push(position)
        }
    }

    return map;
}

/** Indexes additional airport prefixes. ICAO lookups use getAirport separately. */
export function getAirportsPrefixesMap(this: OpenMapDataState, airports?: DataResult['airports']) {
    airports ??= this.localData?.airports
    if (!airports) throw new OpenMapDataError('Provide airports to getAirportsPrefixesMap')

    const map: Record<string, AirportCompiled> = Object.create(null)
    for (const airport of Object.values(airports)) {
        for (const prefix of airport.prefixes ?? []) map[prefix.toUpperCase()] = airport
    }
    return map
}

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
        const data = this.localData
        const prefixes = getPositionsPrefixesMap.call(this)
        const divisions = Object.values(data.data.divisions)
        const countries = divisions.flatMap(division => division.countries ?? [])
        const airportPrefixes = getAirportsPrefixesMap.call(this)
        this.dataGet = {
            getMapData: this.dataGet?.getMapData?.bind(this.dataGet),
            version: data.version,
            getCountries: () => countries,
            getAirport: key => data.airports[key],
            getAirportByPrefix: prefix => airportPrefixes[prefix.toUpperCase()],
            getAirports: () => Object.values(data.airports),
            getDivision: key => data.data.divisions[key],
            getDivisions: () => divisions,
            getPosition: key => data.data.positions[key],
            getPositions: ids => ids
                ? ids.map(id => data.data.positions[id]).filter(Boolean)
                : Object.values(data.data.positions),
            getPositionsByPrefix: key => prefixes[key.toUpperCase()] ?? [],
            getSector: key => data.data.sectors[key],
            getSectors: ids => ids
                ? ids.map(id => data.data.sectors[id]).filter(Boolean)
                : Object.values(data.data.sectors),
            getVolume: key => data.volumes[key],
            getVolumes: () => Object.values(data.volumes),
        }
    }
    if (!this.dataGet) throw new OpenMapDataError('Provide dataGet, localConfig or browserIDBCache to load Open Map Data')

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
