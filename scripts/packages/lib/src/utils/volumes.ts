import {getOne} from "./storage.ts";
import type {FeatureCollection} from "geojson";
import type {VolumeCompiled, VolumePropertiesCompiled, VolumeUnitDefinition} from "shared/types";
import {assertActive, type OpenMapDataState} from "../class.ts";
import {CombinedWorker} from "./combined-worker.ts";
import {combineVolumes, hasGeometry, type Geometry, type RenderVolume} from "./combine.ts";
import {OpenMapDataError} from "./error.ts";
import {getSectorVolumeIds, type MappingOptions} from "./mapping.ts";

export interface VolumeOptions extends MappingOptions {
    altitude: number | null
    all?: boolean
    combined?: boolean
}

/** Converts a vertical limit in flight levels, metres or feet to feet. */
function feet(limit: VolumeUnitDefinition) {
    if (limit.unit === 'FL') return limit.value * 100
    if (limit.unit === 'm') return limit.value / 0.3048
    return limit.value
}

/** Identifies the FL000–999 overview volume used when no altitude is selected or no detailed layers exist. */
function fullRange({properties: {floor, ceiling}}: VolumeCompiled) {
    return floor.unit === 'FL' && floor.value === 0 && ceiling.unit === 'FL' && ceiling.value === 999
}

/** Tests altitude against an inclusive floor and exclusive ceiling. FL000 and FL999 denote open bounds. */
function containsAltitude({properties: {floor, ceiling}}: VolumeCompiled, altitude: number) {
    // FL000 and FL999 mark open bounds even on a layer with only one finite limit.
    const aboveFloor = (floor.unit === 'FL' && floor.value === 0) || altitude >= feet(floor)
    const belowCeiling = (ceiling.unit === 'FL' && ceiling.value === 999) || altitude < feet(ceiling)
    return aboveFloor && belowCeiling
}

/** Follows geometryFromVolume references while preserving the selected volume ID and limits. Rejects cycles and empty geometry. */
async function resolveGeometry(volume: VolumeCompiled, load: (id: string) => Promise<VolumeCompiled>): Promise<RenderVolume> {
    const seen = new Set<string>()
    let current = volume
    while (!current.geometry && current.properties.geometryFromVolume) {
        if (seen.has(current.id)) throw new OpenMapDataError('Circular geometryFromVolume for ' + volume.id)
        seen.add(current.id)
        current = await load(current.properties.geometryFromVolume)
    }
    if (!hasGeometry(current)) throw new OpenMapDataError('Empty geometry for ' + volume.id)
    return {...volume, geometry: current.geometry}
}

/** Reads the combined outline from cache or computes and stores it. Falls back to the current thread if the worker is unavailable. */
async function combine(state: OpenMapDataState, sectorId: string, volumes: RenderVolume[], inputs: string) {
    const options = state.combinedOptions
    const browser = typeof window !== 'undefined'
    const database = browser && options?.browserIDBCache ? state.database : undefined
    let key: string | undefined
    if (database || (!browser && (options?.getCachedData || options?.setCachedData))) {
        const hash = await globalThis.crypto?.subtle?.digest('SHA-256', new TextEncoder().encode(inputs))
        if (hash) key = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
    }
    if (key) {
        try {
            const cached = browser
                ? await database?.getCombined(key)
                : (await options?.getCachedData?.(key))?.volumes[0]
            if (cached?.id === sectorId && hasGeometry(cached)) return cached
        } catch (error) {
            console.error(error)
        }
    }

    assertActive(state)
    const result = options?.useWorker === false
        ? combineVolumes(sectorId, volumes)
        : await (state.combinedWorker ??= new CombinedWorker()).run(sectorId, volumes)
    assertActive(state)
    if (key) {
        try {
            if (browser) await database?.setCombined(key, result)
            else await options?.setCachedData?.(key, {volumes: [result]})
        } catch (error) {
            console.error(error)
        }
    }
    return result
}

/** Shares pending requests for the same geometry and map version so the union runs only once. */
async function getCombined(state: OpenMapDataState, sectorId: string, volumes: RenderVolume[]) {
    const inputs = JSON.stringify([1, state.dataGet!.version, sectorId, volumes.map(volume => volume.geometry)])
    // Cache the actual shapes: an ownership change may replace the volumes without changing the map version.
    assertActive(state)
    const requests = state.combinedRequests ??= new Map()
    // Register the work before hashing, so even fast synchronous unions share a single request.
    let pending = requests.get(inputs)
    if (!pending) {
        pending = combine(state, sectorId, volumes, inputs).finally(() => requests.delete(inputs))
        requests.set(inputs, pending)
    }
    return pending
}

/** Loads volumes for one sector, filters them by altitude and returns GeoJSON. Overview requests can combine detailed layers. */
export async function getVolumesForSector(
    this: OpenMapDataState, sectorId: string, options: VolumeOptions,
): Promise<FeatureCollection<Geometry, VolumePropertiesCompiled>> {
    const source = this.dataGet!
    const feed = this.datafeed!
    const sector = await getOne(source, 'sectors', sectorId)
    assertActive(this)
    if (!sector) throw new OpenMapDataError('Unknown sector ' + sectorId)
    const collection: FeatureCollection<Geometry, VolumePropertiesCompiled> = {type: 'FeatureCollection', features: []}
    const ids = await getSectorVolumeIds(this, feed, sector, options)
    if (!ids.length) return collection

    const requested = [...new Set(ids)]
    const records = await source.get('volumes', requested)
    const volumes = requested.map((id, index) => {
        const volume = records[index]
        if (!volume) throw new OpenMapDataError('Missing volume ' + id)
        return volume
    })
    const loaded = new Map(volumes.map(volume => [volume.id, Promise.resolve(volume)]))
    /** Loads each volume ID once per request, including shared geometry references. */
    function load(id: string) {
        let volume = loaded.get(id)
        if (!volume) {
            volume = getOne(source, 'volumes', id).then(value => {
                if (!value) throw new OpenMapDataError('Missing volume ' + id)
                return value
            })
            loaded.set(id, volume)
        }
        return volume
    }
    const {altitude, all} = options
    const combined = options.combined ?? this.combinedOptions?.autoCombine ?? false
    const full = volumes.filter(fullRange)
    const detailed = volumes.filter(volume => !fullRange(volume))
    let selected = volumes
    if (!all) {
        if (altitude !== null && detailed.length) {
            selected = detailed.filter(volume => containsAltitude(volume, altitude))
        } else if (full.length) {
            selected = full
        } else if (!combined) {
            return collection
        }
    }

    const resolved = await Promise.all(selected.map(volume => resolveGeometry(volume, load)))
    assertActive(this)
    if (all) {
        collection.features = resolved
        return collection
    }
    const unique = new Map<string, RenderVolume>()
    for (const volume of resolved) {
        const key = JSON.stringify(volume.geometry)
        if (!unique.has(key)) unique.set(key, volume)
    }
    const features = [...unique.values()]
    collection.features = altitude === null && !full.length && features.length
        ? [await getCombined(this, sectorId, features)]
        : features
    return collection
}
