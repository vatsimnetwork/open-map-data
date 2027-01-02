import type {AirportCompiled, Country, Division, PositionDefinitionCompiled, SectorCompiled, VolumeCompiled} from "shared/types";
import {buildAirportPrefixes, buildPositionPrefixes, type PrefixIndexes} from "../../../shared/prefixes.ts";
import type {DataResult} from "../class.ts";
import type {ControllerMapping} from "./mapping.ts";

export interface MapDataTypes {
    airports: AirportCompiled
    divisions: Division
    positions: PositionDefinitionCompiled
    sectors: SectorCompiled
    volumes: VolumeCompiled
}

type MaybePromise<T> = T | PromiseLike<T>

export interface MapStorage extends Partial<PrefixIndexes> {
    version: string
    /** Supply countries for synchronous getAirportCountry() lookups. */
    countries?: Country[]
    /**
     * Return records in key order, using null or undefined for missing keys.
     * Only when a prefix index is omitted, the library requests the corresponding
     * full collection (positions or airports) without keys once per version.
     */
    get<K extends keyof MapDataTypes>(type: K, keys?: string[]): MaybePromise<Array<MapDataTypes[K] | null | undefined>>
    /** Optional application-provided mapping, keyed by uppercase callsign. */
    getMapData?: (callsigns: string[]) => MaybePromise<ReadonlyMap<string, ControllerMapping>>
}

export function createMapMetadata(data: DataResult) {
    return {
        version: data.version,
        countries: Object.values(data.data.divisions).flatMap(division => division.countries ?? []),
        positionPrefixes: data.data.positionPrefixes ?? buildPositionPrefixes(Object.values(data.data.positions)),
        airportPrefixes: data.data.airportPrefixes ?? buildAirportPrefixes(Object.values(data.airports)),
    }
}

/** Uses the supplied records directly. Prefix indexes only contain IDs and ICAOs. */
export function createMemoryStorage(data: DataResult): MapStorage {
    const collections: {[K in keyof MapDataTypes]: Record<string, MapDataTypes[K]>} = {
        airports: data.airports,
        divisions: data.data.divisions,
        positions: data.data.positions,
        sectors: data.data.sectors,
        volumes: data.volumes,
    }
    return {
        ...createMapMetadata(data),
        get(type, keys) {
            const records = collections[type]
            return keys ? keys.map(key => Object.hasOwn(records, key) ? records[key] : undefined) : Object.values(records)
        },
    }
}

export async function getOne<K extends keyof MapDataTypes>(source: MapStorage, type: K, key: string) {
    const [item] = await source.get(type, [key])
    return item ?? undefined
}

export async function getMany<K extends keyof MapDataTypes>(source: MapStorage, type: K, keys?: string[]) {
    const records = await source.get(type, keys)
    return records.filter(record => record != null)
}
