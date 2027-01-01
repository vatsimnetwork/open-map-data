import {assertActive, type DataResult, type OpenMapDataState} from "../class.ts";
import {fetchDatafeed} from "./datafeed.ts";
import {OpenMapDataError} from "./error.ts";
import type {PositionDefinitionCompiled} from "shared/types";

export function getPositionsPrefixesMap(this: OpenMapDataState, positions?: DataResult['data']['positions']) {
    positions ??= this.localData?.data.positions

    if (!positions)
        throw new OpenMapDataError('Data is not defined in getPrefixesCache. You can pass it via parameter or set up dataGet')

    const map: Record<string, PositionDefinitionCompiled[]> = {}

    for (let key in positions) {
        const position = positions[key]

        for (const suffix of position.suffixes) {
            if (!map[suffix]) map[suffix] ??= []
            map[suffix].push(position)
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
        this.localData = {
            airports: JSON.parse(readFileSync(new URL("airports.json", dist), 'utf-8')),
            data: JSON.parse(readFileSync(new URL("data.json", dist), 'utf-8')),
            volumes: JSON.parse(readFileSync(new URL("volumes.json", dist), 'utf-8')),
        }

        const prefixes = getPositionsPrefixesMap.call(this)

        this.dataGet = {
            getAirport: key => this.localData!.airports[key],
            getDivision: key => this.localData!.data.divisions[key],
            getDivisions: () => Object.values(this.localData!.data.divisions),
            getPosition: key => this.localData!.data.positions[key],
            getPositions: () => Object.values(this.localData!.data.positions),
            getPositionsByPrefix: key => prefixes[key],
            getSector: key => this.localData!.data.sectors[key],
            getSectors: () => Object.values(this.localData!.data.sectors),
            getVolume: key => this.localData!.volumes[key],
            getVolumes: () => Object.values(this.localData!.volumes),
        }
    } else if (this.dataFetchOptions && this.dataFetchOptions.autoUpdate !== false && typeof window === 'undefined') {
        throw new OpenMapDataError('Not implemented')
    } else if (data) {
        throw new OpenMapDataError('Not implemented')
    } else if (!this.dataGet) {
        throw new OpenMapDataError('You must define at least one source for Open Map Data')
    }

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
