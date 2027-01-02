import {buildAirportPrefixes, buildPositionPrefixes, type PrefixIndexes} from "../../../shared/prefixes.ts";
import type {DataResult, OpenMapDataState} from "../class.ts";
import {getMany, getOne, type MapStorage as Source} from "./storage.ts";

type PendingIndexes = {
    version: string
    positions?: Promise<PrefixIndexes['positionPrefixes']>
    airports?: Promise<PrefixIndexes['airportPrefixes']>
}

// External stores without an index need only one full read per collection and map version.
const pending = new WeakMap<Source, PendingIndexes>()

function indexes(source: Source) {
    let entry = pending.get(source)
    if (entry?.version !== source.version) {
        entry = {version: source.version}
        pending.set(source, entry)
    }
    return entry
}

export function positionPrefixes(source: Source) {
    if (source.positionPrefixes) return source.positionPrefixes
    const cache = indexes(source)
    cache.positions ??= getMany(source, 'positions').then(buildPositionPrefixes).catch(error => {
        cache.positions = undefined
        throw error
    })
    return cache.positions
}

function airportPrefixes(source: Source) {
    if (source.airportPrefixes) return source.airportPrefixes
    const cache = indexes(source)
    cache.airports ??= getMany(source, 'airports').then(buildAirportPrefixes).catch(error => {
        cache.airports = undefined
        throw error
    })
    return cache.airports
}

export async function getAirportByPrefix(source: Source, prefix: string) {
    const icao = (await airportPrefixes(source))[prefix]
    return icao ? getOne(source, 'airports', icao) : undefined
}

/** Returns a copy of the base prefix to position IDs index. */
export async function getPositionsPrefixesMap(this: OpenMapDataState, positions?: DataResult['data']['positions']) {
    if (positions) return buildPositionPrefixes(Object.values(positions))
    return structuredClone(await positionPrefixes(this.dataGet!))
}

/** Returns a copy of the airport alias to ICAO index. */
export async function getAirportsPrefixesMap(this: OpenMapDataState, airports?: DataResult['airports']) {
    if (airports) return buildAirportPrefixes(Object.values(airports))
    return structuredClone(await airportPrefixes(this.dataGet!))
}
