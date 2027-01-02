import {getOne, getMany} from "./storage.ts";
import type {
    AirportCompiled, DatafeedV4Controller, Division, PositionDefinitionCompiled,
    SectorCompiled,
} from "shared/types";
import {assertActive, type OpenMapDataState, type StoredDatafeed, type RunwayConfig} from "../class.ts";
import {matchesRunway, matchesTime, runwayRules, selectRunways} from "./runways.ts";
import {basePrefix} from "../../../shared/prefixes.ts";
import {getAirportByPrefix, positionPrefixes} from "./prefixes.ts";
import {matchPositions, splitCallsign} from "./callsign.ts";
import {activeRule, addMode, distributeSectors, extraSectorIds, ownershipRules, type Owners} from "./ownership.ts";

export interface ControllerMapping {
    positions: string[]
    sectors: string[]
    airport?: string
    ownership?: string[]
    extended?: Record<string, string>
    /** Display frequencies in MHz for extended sectors, keyed by sector ID. */
    sectorFrequencies?: Record<string, number>
}

export type MappedController<T = DatafeedV4Controller> = T & {mapData: ControllerMapping}
export interface MappingOptions {
    runwayConfig?: RunwayConfig
}

type DataGet = NonNullable<OpenMapDataState['dataGet']>

/** Returns the country with the longest matching ICAO prefix. Builds the index on first use and rebuilds it when the map version changes. */
export function getAirportCountry(this: OpenMapDataState, icao: string): string | undefined {
    const source = this.dataGet!
    if (this.countries?.version !== source.version) {
        const prefixes = new Map<string, string>()
        for (const country of source.countries ?? []) {
            for (const prefix of country.prefixes) prefixes.set(prefix.toUpperCase(), country.name)
        }
        this.countries = {version: source.version, prefixes}
    }
    const code = icao.toUpperCase()
    for (let length = code.length; length > 0; length--) {
        const country = this.countries.prefixes.get(code.slice(0, length))
        if (country !== undefined) return country
    }
}

/** Loads sectors currently in effect for positions explicitly linked to the airport. These sectors provide the fallback runway rules. */
async function airportSectors(source: DataGet, icao: string) {
    const airport = await getOne(source, 'airports', icao)
    const refs = airport?.resolvedPositions ?? []
    if (!refs.length) return []
    const positions = await getMany(source, 'positions', refs.map(ref => ref.id))
    const ids = [...new Set(positions.flatMap(position => position.sectors))]
    if (!ids.length) return []
    const now = new Date()
    return (await getMany(source, 'sectors', ids)).filter(sector => matchesTime(sector, now))
}

/** Determines active runways from explicit settings, ATIS or the rules of linked sectors. */
export async function getActiveRunways(this: OpenMapDataState, icao: string, options?: MappingOptions) {
    const feed = this.datafeed!
    const code = icao.toUpperCase()
    const result = await selectRunways(this, feed, code, () => airportSectors(this.dataGet!, code), options?.runwayConfig)
    assertActive(this)
    return result
}

/** Looks up the airport by ICAO and checks for longer configured prefixes that match the callsign. */
async function matchAirport(source: DataGet, prefix: string) {
    const icao = prefix.slice(0, 4)
    const airport = icao.length === 4 ? await getOne(source, 'airports', icao) : undefined
    // A longer configured alias can override the ICAO at the start of the callsign.
    let alias = prefix
    while (alias && (!airport || alias.length > icao.length)) {
        const match = await getAirportByPrefix(source, alias)
        if (match) return match
        const separator = alias.lastIndexOf('_')
        if (separator < 0) break
        alias = alias.slice(0, separator)
    }
    return airport
}

/** Loads each base prefix once, reusing groups already fetched for the target controller. */
async function loadPositions(source: DataGet, prefixes: Set<string>, groups = new Map<string, PositionDefinitionCompiled[]>()) {
    const missing = [...prefixes].filter(prefix => !groups.has(prefix))
    if (!missing.length) return groups
    const index = await positionPrefixes(source)
    const ids = new Set(missing.flatMap(prefix => index[prefix] ?? []))
    const positions = ids.size ? await getMany(source, 'positions', [...ids]) : []
    const byId = new Map(positions.map(position => [position.id, position]))
    for (const prefix of missing) {
        const matches = (index[prefix] ?? []).map(id => byId.get(id)).filter(position => position !== undefined)
        groups.set(prefix, matches)
    }
    return groups
}

interface ControllerMatch {
    controller: DatafeedV4Controller
    positions: PositionDefinitionCompiled[]
    airport?: AirportCompiled | null
}

async function matchControllers(source: DataGet, controllers: DatafeedV4Controller[]) {
    const prefixes = new Set(controllers.map(controller => basePrefix(controller.callsign)))
    const groups = await loadPositions(source, prefixes)
    const airports = new Map<string, ReturnType<typeof matchAirport>>()
    const matches = await Promise.all(controllers.map(async controller => {
        const {prefix} = splitCallsign(controller.callsign)
        if (!airports.has(prefix)) airports.set(prefix, matchAirport(source, prefix))
        const positions = matchPositions(controller, groups.get(basePrefix(controller.callsign))!)
        return {controller, positions, airport: await airports.get(prefix)}
    }))
    return {matches, groups}
}

function addOwner(owners: Owners, id: string, controller: MappedController) {
    if (!owners.has(id)) owners.set(id, [])
    owners.get(id)!.push(controller)
}

function collectOwners(matches: ControllerMatch[], sectors: SectorCompiled[]) {
    const activeIds = new Set(sectors.map(sector => sector.id))
    const owners: Owners = new Map()
    const positionsById = new Map<string, PositionDefinitionCompiled>()
    const controllers = matches.map(({controller, positions, airport}) => {
        const mapped: MappedController = {...controller, mapData: {positions: [], sectors: []}}
        if (airport) mapped.mapData.airport = airport.icao
        // Ownership overrides can refer to positions hidden by the current schedule or runways.
        for (const position of positions) {
            positionsById.set(position.id, position)
            addOwner(owners, position.id, mapped)
            if (!position.sectors.length || position.sectors.some(id => activeIds.has(id))) {
                mapped.mapData.positions.push(position.id)
            }
        }
        return mapped
    })
    return {controllers, owners, positionsById}
}

/** Determines active runways once per airport referenced by the selected sectors. */
async function selectSectorRunways(
    state: OpenMapDataState, feed: StoredDatafeed, sectors: SectorCompiled[], options?: MappingOptions,
) {
    const icaos = new Set(sectors.flatMap(sector => runwayRules(sector).map(rule => rule.airport.toUpperCase())))
    const active = new Map<string, string[]>()
    await Promise.all([...icaos].map(async icao => {
        active.set(icao, await selectRunways(state, feed, icao, sectors, options?.runwayConfig))
    }))
    return active
}

/** Loads potential owners of the selected sectors and checks only callsigns with matching base prefixes. */
async function findCompetitors(
    source: DataGet, controllers: DatafeedV4Controller[], sectors: SectorCompiled[], divisions: Map<string, Division>,
    target?: ControllerMatch, groups?: Map<string, PositionDefinitionCompiled[]>,
) {
    const ids = new Set<string>()
    for (const sector of sectors) {
        for (const owner of sector.resolvedPositions) ids.add(owner.id)
        for (const {rule} of ownershipRules(sector, divisions)) {
            for (const owner of rule.resolvedPositions ?? []) ids.add(owner.id)
        }
    }
    const targetPositions = target?.positions ?? []
    for (const position of targetPositions) ids.delete(position.id)
    const candidates = ids.size ? await getMany(source, 'positions', [...ids]) : []
    const prefixes = new Set([...targetPositions, ...candidates].flatMap(item => item.prefixes.map(basePrefix)))
    const online = new Set(controllers.map(controller => basePrefix(controller.callsign)))
    const needed = new Set([...prefixes].filter(prefix => online.has(prefix)))
    const positions = await loadPositions(source, needed, groups)
    return controllers.map((controller): ControllerMatch => {
        if (controller === target?.controller) return target
        const prefix = basePrefix(controller.callsign)
        const candidates = needed.has(prefix) ? positions.get(prefix) : undefined
        return {controller, positions: candidates ? matchPositions(controller, candidates) : []}
    })
}

/** Load scheduled sectors first, then include additional sectors announced in ATIS. */
async function loadSectors(source: DataGet, matches: ControllerMatch[], now: Date) {
    const sectorIds = new Set(matches.flatMap(match => match.positions.flatMap(position => position.sectors)))
    const sectors = sectorIds.size ? await getMany(source, 'sectors', [...sectorIds]) : []
    const timed = sectors.filter(sector => matchesTime(sector, now))
    const codes = new Set(timed.map(sector => sector.division))
    // An extension can originate at a position or airport with no sectors of its own.
    for (const {controller, positions, airport} of matches) {
        if (!controller.text_atis?.length) continue
        for (const position of positions) {
            if (!position.sectors.length) codes.add(position.division)
        }
        if (airport && !positions.length) codes.add(airport.division)
    }
    const records = codes.size ? await getMany(source, 'divisions', [...codes]) : []
    const divisions = new Map(records.map(division => [division.code, division]))

    const extraIds = extraSectorIds(divisions, matches.map(match => match.controller), sectorIds)
    if (extraIds.length) {
        const extra = await getMany(source, 'sectors', extraIds)
        timed.push(...extra.filter(sector => matchesTime(sector, now)))
    }
    return {timed, divisions}
}

/** A single-controller request expands to competing owners only after filtering the target's sectors. */
async function calculateMapping(
    state: OpenMapDataState, feed: StoredDatafeed, options?: MappingOptions, target?: DatafeedV4Controller,
) {
    const source = state.dataGet!
    const now = new Date()
    const controllers = [...feed.controllers.values()]
    const {matches, groups} = await matchControllers(source, target ? [target] : controllers)
    const {timed, divisions} = await loadSectors(source, matches, now)
    const runways = await selectSectorRunways(state, feed, timed, options)
    const eligible = timed.filter(sector => matchesRunway(sector, runways))
    const participants = target
        ? await findCompetitors(source, controllers, eligible, divisions, matches[0], groups)
        : matches
    assertActive(state)
    const context = collectOwners(participants, eligible)
    distributeSectors(eligible, {...context, divisions})
    return context.controllers
}

/** Selects volumes for one sector by time, runway and ownership. Checks controllers only when a rule can override the volume list. */
export async function getSectorVolumeIds(
    state: OpenMapDataState, feed: StoredDatafeed, sector: SectorCompiled, options: MappingOptions,
) {
    const source = state.dataGet!
    const now = new Date()
    if (!matchesTime(sector, now)) return []
    const rules = runwayRules(sector)
    if (rules.length) {
        const active = await selectSectorRunways(state, feed, [sector], options)
        if (!matchesRunway(sector, active)) return []
    }

    // A volume request only needs the owners of this sector, not a full render pass.
    const division = await getOne(source, 'divisions', sector.division)
    if (!division) return sector.volumes
    const divisions = new Map([[division.code, division]])
    const hasOverrides = [...ownershipRules(sector, divisions)].some(({volumes}) => volumes)
    if (!hasOverrides) return sector.volumes
    const controllers = [...feed.controllers.values()]
    const matches = await findCompetitors(source, controllers, [sector], divisions)
    const {owners} = collectOwners(matches, [sector])
    return activeRule(sector, divisions, owners)?.volumes ?? sector.volumes
}

/** Reads mapData by callsign from the external provider or the shared cache. On a cache miss, maps the entire feed and retains only the mapping results. */
async function getMapData(state: OpenMapDataState, feed: StoredDatafeed, options?: MappingOptions) {
    const source = state.dataGet!
    if (source.getMapData) return source.getMapData([...feed.controllers.keys()])

    // A one-off runway override must not replace the default mapping for this feed.
    const cacheable = state.cacheMapData !== false && !options?.runwayConfig && state.datafeed === feed
    const version = source.version
    if (cacheable && state.mapDataCache?.version === version) return state.mapDataCache.result

    const result = calculateMapping(state, feed, options).then(mapped =>
        new Map(mapped.map(controller => [controller.callsign.toUpperCase(), controller.mapData]))
    )
    if (cacheable) {
        // Share in-flight work. A late result cannot overwrite a newer feed's cache.
        state.mapDataCache = {version, result}
        result.catch(() => {
            if (state.mapDataCache?.result === result) state.mapDataCache = undefined
        })
    }
    return result
}

/** Copies mapData when building a public controller object so callers cannot mutate the cached mapping. */
function withMapData<T extends DatafeedV4Controller>(controller: T, mappings: ReadonlyMap<string, ControllerMapping>): MappedController<T> {
    const data = mappings.get(controller.callsign.toUpperCase())
    // Callers and airport-specific ownership must not mutate the cached mapping.
    return {...controller, mapData: data ? structuredClone(data) : {positions: [], sectors: []}}
}

/** Maps one controller. For a simulated or modified controller, recalculates its sectors against other eligible owners. */
export async function mapController<T extends DatafeedV4Controller>(
    this: OpenMapDataState, controller: T, options?: MappingOptions,
): Promise<MappedController<T>> {
    const feed = this.datafeed!
    const source = this.dataGet!
    const key = controller.callsign.toUpperCase()
    const current = feed.controllers.get(key)
    if (source.getMapData) {
        const mappings = await source.getMapData([key])
        return withMapData(controller, mappings)
    }
    // A caller can supply a simulated controller or override the live ATIS.
    if (current === controller && this.cacheMapData !== false && !options?.runwayConfig &&
        this.mapDataCache?.version === source.version) {
        return withMapData(controller, await this.mapDataCache.result)
    }
    const controllers = new Map(feed.controllers)
    controllers.set(key, controller)
    const mapped = await calculateMapping(this, {...feed, controllers}, options, controller)
    const result = mapped.find(item => item.callsign === controller.callsign)!
    return {...controller, mapData: result.mapData}
}

/** Returns controllers with mapData in feed order. */
export async function mapControllers(this: OpenMapDataState, options?: MappingOptions) {
    const feed = this.datafeed!
    const mappings = await getMapData(this, feed, options)
    return [...feed.controllers.values()].map(controller => withMapData(controller, mappings))
}

/** Selects local controllers and configured position owners from the mapping. Lists DEL, RMP, GND and TWR first, then owners in configuration order. */
export async function getAirportOwnership(this: OpenMapDataState, icao: string, options?: MappingOptions) {
    const code = icao.toUpperCase()
    const source = this.dataGet!
    const feed = this.datafeed!
    const airport = await getOne(source, 'airports', code)
    if (!airport) return []
    const [mappings, division] = await Promise.all([
        getMapData(this, feed, options), getOne(source, 'divisions', airport.division),
    ])
    const divisions = new Map<string, Division>()
    if (division) divisions.set(division.code, division)
    const result = new Set<MappedController>()
    const owners: Owners = new Map()
    const local: MappedController[] = []
    const relevant = new Set(airport.resolvedPositions?.map(item => item.id))
    for (const {rule} of ownershipRules(airport, divisions)) {
        for (const position of rule.resolvedPositions ?? []) relevant.add(position.id)
    }
    // Only materialize controllers who can appear in the requested airport's hierarchy.
    for (const [callsign, controller] of feed.controllers) {
        const data = mappings.get(callsign)
        if (!data || (data.airport !== code && !data.positions.some(id => relevant.has(id)))) continue
        const mapped = withMapData(controller, mappings)
        if (data.airport === code) local.push(mapped)
        for (const id of data.positions) {
            if (!relevant.has(id)) continue
            addOwner(owners, id, mapped)
        }
    }
    const mode = activeRule(airport, divisions, owners)
    for (const suffix of ['DEL', 'RMP', 'GND', 'TWR']) {
        for (const controller of local) {
            if (splitCallsign(controller.callsign).suffix === suffix) result.add(controller)
        }
    }
    // The compiler expands airport references and parent chains in their configured order.
    const positions = mode?.positions ?? airport.resolvedPositions
    // An airport without a top-down list can still have a directly mapped approach.
    if (!positions?.length) {
        for (const controller of local) {
            if (controller.mapData.positions.length && splitCallsign(controller.callsign).suffix === 'APP') {
                result.add(controller)
            }
        }
    }
    for (const position of positions ?? []) {
        for (const controller of owners.get(position.id) ?? []) result.add(controller)
    }
    for (const controller of result) addMode(controller, mode?.name)
    return [...result]
}
