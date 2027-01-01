import type {
    AirportCompiled, Configuration, DatafeedV4Controller, Division, PositionDefinitionCompiled,
    PositionReference, SectorCompiled,
} from "shared/types";
import {assertActive, type OpenMapDataState, type StoredDatafeed, type RunwayConfig} from "../class.ts";
import {matchesRunway, matchesTime, runwayRules, selectRunways} from "./runways.ts";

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
type Area = Pick<SectorCompiled, 'division' | 'subdivision' | 'fir'>
type Owners = Map<string, MappedController[]>

/** Returns the country with the longest matching ICAO prefix. Builds the index on first use and rebuilds it when the map version changes. */
export function getAirportCountry(this: OpenMapDataState, icao: string): string | undefined {
    const source = this.dataGet!
    if (this.countries?.version !== source.version) {
        const prefixes = new Map<string, string>()
        for (const country of source.getCountries()) {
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
    const airport = await source.getAirport(icao)
    const refs = airport?.resolvedPositions ?? []
    if (!refs.length) return []
    const positions = await source.getPositions(refs.map(ref => ref.id))
    const ids = [...new Set(positions.flatMap(position => position.sectors))]
    if (!ids.length) return []
    const now = new Date()
    return (await source.getSectors(ids)).filter(sector => matchesTime(sector, now))
}

/** Determines active runways from explicit settings, ATIS or the rules of linked sectors. */
export async function getActiveRunways(this: OpenMapDataState, icao: string, options?: MappingOptions) {
    const feed = this.datafeed!
    const code = icao.toUpperCase()
    const result = await selectRunways(this, feed, code, () => airportSectors(this.dataGet!, code), options?.runwayConfig)
    assertActive(this)
    return result
}

/** Splits the callsign at the last underscore. EKDK_B_CTR yields the prefix EKDK_B and the suffix CTR. */
function splitCallsign(callsign: string) {
    const code = callsign.toUpperCase()
    const separator = code.lastIndexOf('_')
    if (separator < 0) return {prefix: code, suffix: ''}
    return {prefix: code.slice(0, separator), suffix: code.slice(separator + 1)}
}

/** Returns the shared lookup key for callsigns and position prefixes such as BOS_11. */
function basePrefix(value: string) {
    return value.split('_')[0].toUpperCase()
}

/** Checks suffix and frequency, keeping the longest matching prefixes and excluding descendants of a matching parent. */
function matchPositions(controller: DatafeedV4Controller, candidates: PositionDefinitionCompiled[]) {
    const {prefix, suffix} = splitCallsign(controller.callsign)
    let longest = 0
    const positions: PositionDefinitionCompiled[] = []
    for (const position of candidates) {
        if (!position.suffixes.some(value => value.toUpperCase() === suffix)) continue
        if (position.frequency !== undefined && position.frequency !== Number(controller.frequency)) continue

        // A single lookup covers BOS, BOS_1 and BOS_11. Only the longest match wins.
        for (const value of position.prefixes) {
            if (value.length < longest || !prefix.startsWith(value.toUpperCase())) continue
            if (value.length > longest) positions.length = 0
            longest = value.length
            positions.push(position)
        }
    }

    // A shared callsign represents the parent. A child with its own callsign stays independent.
    const ids = new Set(positions.map(position => position.id))
    return positions.filter(position => !position.resolvedParent?.some(parent => ids.has(parent.id)))
}

/** Looks up the airport by ICAO and checks for longer configured prefixes that match the callsign. */
async function matchAirport(source: DataGet, callsign: string) {
    const {prefix} = splitCallsign(callsign)
    const icao = prefix.slice(0, 4)
    const airport = icao.length === 4 ? await source.getAirport(icao) : undefined
    // A longer configured alias can override the ICAO at the start of the callsign.
    let alias = prefix
    while (alias && (!airport || alias.length > icao.length)) {
        const match = await source.getAirportByPrefix(alias)
        if (match) return match
        const separator = alias.lastIndexOf('_')
        if (separator < 0) break
        alias = alias.slice(0, separator)
    }
    return airport
}

/** Returns configurations in priority order, starting with the FIR, followed by the subdivision and division. */
function configurations(area: Area, divisions: Map<string, Division>): Configuration[] {
    const division = divisions.get(area.division)
    if (!division) return []
    const fir = division.firs?.[area.fir]?.configuration
    const subdivision = area.subdivision ? division.subdivisions?.[area.subdivision]?.configuration : undefined
    return [fir, subdivision, division.configuration].filter((config): config is Configuration => !!config)
}

/** Matches a standalone ownership or extension identifier in ATIS. If a frequency is specified, it must immediately follow the identifier. */
function hasIdentifier(controller: DatafeedV4Controller, identifier: string, frequency?: number) {
    const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const next = frequency === undefined ? '' : '\\s+' + frequency.toFixed(3).replace('.', '\\.') + '(?!\\.\\d)'
    // Match whole identifiers, including multi-word names, without matching BJE inside BJE1.
    const pattern = new RegExp('(?:^|[^A-Z0-9_])' + escaped + next + '(?=$|[^A-Z0-9_])', 'i')
    return pattern.test(controller.text_atis?.join(' ') ?? '')
}

/** Selects the first ownership rule announced in ATIS by one of the eligible controllers for the sector or airport. */
function activeRule(
    area: Area, id: string, kind: 'sectors' | 'airports', divisions: Map<string, Division>, owners: Owners,
    usualOwners: PositionReference[],
) {
    for (const config of configurations(area, divisions)) {
        for (const [name, rules] of Object.entries(config.ownership ?? {})) {
            const rule = rules[kind]?.[id]
            if (!rule) continue
            const positions = rule.positions ? rule.resolvedPositions ?? [] : usualOwners
            if (positions.some(position => owners.get(position.id)?.some(controller => hasIdentifier(controller, name)))) {
                return {name, rule}
            }
        }
    }
}

/** Adds the active mode to mapData.ownership once. */
function addMode(controller: MappedController, name?: string) {
    if (!name) return
    const modes = controller.mapData.ownership ??= []
    if (!modes.includes(name)) modes.push(name)
}

/** Records the sector ID and active mode. Multiple ownership paths can lead to the same sector. */
function assignSector(controller: MappedController, id: string, name?: string) {
    if (!controller.mapData.sectors.includes(id)) controller.mapData.sectors.push(id)
    addMode(controller, name)
}

/** Finds a controller who can extend into an unoccupied sector. Checks the scope, callsign, ATIS and frequency display settings. */
function extensionOwner(
    sector: SectorCompiled, divisions: Map<string, Division>, controllers: MappedController[],
    positionsById: Map<string, PositionDefinitionCompiled>,
) {
    for (const config of configurations(sector, divisions)) {
        for (const extension of config.extensions ?? []) {
            const {prefixes, suffixes, frequencyRequired, showExtensionFrequency} = {...config.extensionsDefaults, ...extension}
            for (const mapping of extension.mapping ?? []) {
                if (!mapping.sectors.some(ref => (typeof ref === 'string' ? ref : ref.id) === sector.id)) continue
                if (frequencyRequired && mapping.frequency === undefined) continue
                // The schema uses Hz, while existing division files can specify MHz.
                const frequency = mapping.frequency !== undefined && mapping.frequency >= 1_000_000
                    ? mapping.frequency / 1_000_000
                    : mapping.frequency
                for (const controller of controllers) {
                    if (!controller.text_atis?.length) continue
                    const positions = controller.mapData.positions
                    if (positions.length && !positions.some(id => positionsById.get(id)?.division === sector.division)) continue
                    const {prefix, suffix} = splitCallsign(controller.callsign)
                    if (prefixes && !prefixes.some(value => prefix.startsWith(value.toUpperCase()))) continue
                    if (suffixes && !suffixes.some(value => value === suffix)) continue
                    if (!hasIdentifier(controller, mapping.identifier)) continue
                    const inAtis = frequency !== undefined && hasIdentifier(controller, mapping.identifier, frequency)
                    if (frequencyRequired && !inAtis) continue
                    const show = showExtensionFrequency === 'always' || (showExtensionFrequency === 'when-in-atis' && inAtis)
                    return {controller, frequency: show ? frequency : undefined}
                }
            }
        }
    }
}

/** Loads each base prefix once, reusing groups already fetched for the target controller. */
async function loadPositions(source: DataGet, prefixes: Set<string>, groups = new Map<string, PositionDefinitionCompiled[]>()) {
    await Promise.all([...prefixes].map(async prefix => {
        if (!groups.has(prefix)) groups.set(prefix, await source.getPositionsByPrefix(prefix))
    }))
    return groups
}

/** Creates working copies of controllers with mapData and groups them by matched position ID for owner selection. */
function collectOwners(controllers: DatafeedV4Controller[], matches: PositionDefinitionCompiled[][]) {
    const owners: Owners = new Map()
    const mapped = controllers.map((controller, index): MappedController => {
        const positions = [...new Set(matches[index].map(position => position.id))]
        const result = {...controller, mapData: {positions, sectors: []}}
        for (const id of positions) {
            if (!owners.has(id)) owners.set(id, [])
            owners.get(id)!.push(result)
        }
        return result
    })
    return {mapped, owners}
}

/** Assigns each sector to the first available owner or an extension. Gives fallback sectors only to controllers with no primary assignments. */
function distributeSectors(
    sectors: SectorCompiled[], divisions: Map<string, Division>, owners: Owners, controllers: MappedController[],
    positionsById: Map<string, PositionDefinitionCompiled>,
) {
    const backups = new Map<MappedController, Array<{id: string, name?: string}>>()
    for (const sector of sectors) {
        const mode = activeRule(sector, sector.id, 'sectors', divisions, owners, sector.resolvedPositions)
        const rule = mode?.rule
        const positions = rule?.positions ? rule.resolvedPositions ?? [] : sector.resolvedPositions

        const winner = positions.findIndex(position => owners.has(position.id))
        if (winner !== -1) {
            for (const controller of owners.get(positions[winner].id)!) {
                assignSector(controller, sector.id, mode?.name)
            }
        } else {
            const extension = extensionOwner(sector, divisions, controllers, positionsById)
            if (extension) {
                const {controller, frequency} = extension
                assignSector(controller, sector.id, mode?.name)
                controller.mapData.extended ??= {}
                controller.mapData.extended[sector.id] = controller.callsign
                if (frequency !== undefined) {
                    controller.mapData.sectorFrequencies ??= {}
                    controller.mapData.sectorFrequencies[sector.id] = frequency
                }
            }
        }

        // A parent is a backup only if a descendant took the sector. An EVENT can
        // also displace the original owners, who remain eligible as backups.
        const primary = winner < 0 ? undefined : positionsById.get(positions[winner].id)
        const fallback = primary?.resolvedParent?.filter(parent => positions.some(ref => ref.id === parent.id)) ?? []
        if (rule?.positions) fallback.push(...sector.resolvedPositions)
        for (const position of fallback) {
            for (const controller of owners.get(position.id) ?? []) {
                if (!backups.has(controller)) backups.set(controller, [])
                backups.get(controller)!.push({id: sector.id, name: mode?.name})
            }
        }
    }
    for (const [controller, sectors] of backups) {
        if (controller.mapData.sectors.length) continue
        for (const sector of sectors) assignSector(controller, sector.id, sector.name)
    }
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

/** Finds additional sectors referenced by ownership modes and extensions mentioned in ATIS. Skips IDs already requested. */
function extraSectorIds(divisions: Map<string, Division>, controllers: DatafeedV4Controller[], known: Set<string>) {
    const ids = new Set<string>()
    const withAtis = controllers.filter(controller => controller.text_atis?.length)
    if (!withAtis.length) return []
    for (const division of divisions.values()) {
        const configs = [
            division.configuration,
            ...Object.values(division.subdivisions ?? {}).map(item => item.configuration),
            ...Object.values(division.firs ?? {}).map(item => item.configuration),
        ]
        for (const config of configs) {
            for (const [name, rule] of Object.entries(config?.ownership ?? {})) {
                if (!withAtis.some(controller => hasIdentifier(controller, name))) continue
                for (const id of Object.keys(rule.sectors ?? {})) ids.add(id)
            }
            for (const extension of config?.extensions ?? []) {
                for (const mapping of extension.mapping ?? []) {
                    if (!withAtis.some(controller => hasIdentifier(controller, mapping.identifier))) continue
                    for (const ref of mapping.sectors) ids.add(typeof ref === 'string' ? ref : ref.id)
                }
            }
        }
    }
    return [...ids].filter(id => !known.has(id))
}

/** Loads potential owners of the selected sectors and checks only callsigns with matching base prefixes. */
async function findCompetitors(
    source: DataGet, controllers: DatafeedV4Controller[], sectors: SectorCompiled[], divisions: Map<string, Division>,
    groups?: Map<string, PositionDefinitionCompiled[]>, target?: number, targetPositions: PositionDefinitionCompiled[] = [],
) {
    const ids = new Set<string>()
    for (const sector of sectors) {
        for (const owner of sector.resolvedPositions) ids.add(owner.id)
        for (const config of configurations(sector, divisions)) {
            for (const rule of Object.values(config.ownership ?? {})) {
                for (const owner of rule.sectors?.[sector.id]?.resolvedPositions ?? []) ids.add(owner.id)
            }
        }
    }
    for (const position of targetPositions) ids.delete(position.id)
    const candidates = ids.size ? await source.getPositions([...ids]) : []
    const prefixes = new Set([...targetPositions, ...candidates].flatMap(item => item.prefixes.map(basePrefix)))
    const online = new Set(controllers.map(controller => basePrefix(controller.callsign)))
    const needed = new Set([...prefixes].filter(prefix => online.has(prefix)))
    const positions = await loadPositions(source, needed, groups)
    return controllers.map((controller, index) => {
        if (index === target) return targetPositions
        const prefix = basePrefix(controller.callsign)
        if (!needed.has(prefix)) return []
        return matchPositions(controller, positions.get(prefix)!)
    })
}

/** Maps the entire feed or the controller at the target index. Resolves positions and sectors before applying time, runway and ownership rules. */
async function calculateMapping(
    state: OpenMapDataState, feed: StoredDatafeed, options?: MappingOptions, target?: number,
) {
    const source = state.dataGet!
    const now = new Date()
    const controllers = [...feed.controllers.values()]
    const selected = target === undefined ? controllers : [controllers[target]]
    const prefixes = new Set(selected.map(controller => basePrefix(controller.callsign)))
    const groups = await loadPositions(source, prefixes)
    const selectedMatches = selected.map(controller => matchPositions(controller, groups.get(basePrefix(controller.callsign))!))
    const positions = selectedMatches.flat()
    const sectorIds = new Set(positions.flatMap(position => position.sectors))
    const sectors = sectorIds.size ? await source.getSectors([...sectorIds]) : []
    const timed = sectors.filter(sector => matchesTime(sector, now))
    const divisions = new Map<string, Division>()
    const airports = new Map<string, Promise<AirportCompiled | null | undefined>>()
    const airportMatches = await Promise.all(selected.map(controller => {
        const {prefix} = splitCallsign(controller.callsign)
        if (!airports.has(prefix)) airports.set(prefix, matchAirport(source, controller.callsign))
        return airports.get(prefix)
    }))
    const codes = new Set(timed.map(sector => sector.division))
    // An extension can originate at a position or airport with no sectors of its own.
    for (const [index, controller] of selected.entries()) {
        if (!controller.text_atis?.length) continue
        for (const position of selectedMatches[index]) {
            if (!position.sectors.length) codes.add(position.division)
        }
        const airport = airportMatches[index]
        if (airport && !selectedMatches[index].length) codes.add(airport.division)
    }
    await Promise.all([...codes].map(async code => {
        const division = await source.getDivision(code)
        if (division) divisions.set(code, division)
    }))

    const extraIds = extraSectorIds(divisions, selected, sectorIds)
    if (extraIds.length) {
        const extra = await source.getSectors(extraIds)
        timed.push(...extra.filter(sector => matchesTime(sector, now)))
    }
    const active = await selectSectorRunways(state, feed, timed, options)
    const eligible = timed.filter(sector => matchesRunway(sector, active))
    const activeIds = new Set(eligible.map(sector => sector.id))
    const matches = target === undefined ? selectedMatches
        : await findCompetitors(source, controllers, eligible, divisions, groups, target, positions)
    const {mapped, owners} = collectOwners(controllers, matches)
    assertActive(state)
    for (const [index, airport] of airportMatches.entries()) {
        if (airport) mapped[target ?? index].mapData.airport = airport.icao
    }
    const positionsById = new Map(matches.flat().map(position => [position.id, position]))
    for (const controller of mapped) {
        controller.mapData.positions = controller.mapData.positions.filter(id => {
            const position = positionsById.get(id)!
            return !position.sectors.length || position.sectors.some(sector => activeIds.has(sector))
        })
    }
    distributeSectors(eligible, divisions, owners, mapped, positionsById)
    return mapped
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
    const division = await source.getDivision(sector.division)
    if (!division) return sector.volumes
    const divisions = new Map([[division.code, division]])
    const hasOverrides = configurations(sector, divisions).some(config =>
        Object.values(config.ownership ?? {}).some(rule => rule.sectors?.[sector.id]?.volumes)
    )
    if (!hasOverrides) return sector.volumes
    const controllers = [...feed.controllers.values()]
    const matches = await findCompetitors(source, controllers, [sector], divisions)
    const {owners} = collectOwners(controllers, matches)
    const mode = activeRule(sector, sector.id, 'sectors', divisions, owners, sector.resolvedPositions)
    return mode?.rule && 'volumes' in mode.rule ? mode.rule.volumes ?? sector.volumes : sector.volumes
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
    const target = [...controllers.keys()].indexOf(key)
    const mapped = await calculateMapping(this, {...feed, controllers}, options, target)
    return mapped[target] as MappedController<T>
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
    const airport = await source.getAirport(code)
    if (!airport) return []
    const [mappings, division] = await Promise.all([
        getMapData(this, feed, options), source.getDivision(airport.division),
    ])
    const divisions = new Map<string, Division>()
    if (division) divisions.set(division.code, division)
    const result = new Set<MappedController>()
    const owners: Owners = new Map()
    const local: MappedController[] = []
    const relevant = new Set(airport.resolvedPositions?.map(item => item.id))
    for (const config of configurations(airport, divisions)) {
        for (const rule of Object.values(config.ownership ?? {})) {
            for (const position of rule.airports?.[code]?.resolvedPositions ?? []) relevant.add(position.id)
        }
    }
    // Only materialize controllers who can appear in the requested airport's hierarchy.
    for (const [callsign, controller] of feed.controllers) {
        const data = mappings.get(callsign)
        if (!data || (data.airport !== code && !data.positions.some(id => relevant.has(id)))) continue
        const mapped = withMapData(controller, mappings)
        if (data.airport === code) local.push(mapped)
        for (const id of data.positions) {
            if (!relevant.has(id)) continue
            if (!owners.has(id)) owners.set(id, [])
            owners.get(id)!.push(mapped)
        }
    }
    const mode = activeRule(airport, code, 'airports', divisions, owners, airport.resolvedPositions ?? [])
    for (const suffix of ['DEL', 'RMP', 'GND', 'TWR']) {
        for (const controller of local) {
            if (splitCallsign(controller.callsign).suffix === suffix) result.add(controller)
        }
    }
    // The compiler expands airport references and parent chains in their configured order.
    const positions = mode?.rule.positions ? mode.rule.resolvedPositions : airport.resolvedPositions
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
