import type {
    AirportCompiled, Configuration, DatafeedV4Controller, Division, PositionDefinitionCompiled,
    PositionReference, SectorCompiled,
} from "shared/types";
import {assertActive, type OpenMapDataState, type RequiredDatafeed, type RunwayConfig} from "../class.ts";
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

export async function getActiveRunways(this: OpenMapDataState, icao: string, options?: MappingOptions) {
    const feed = this.datafeed!
    const sectors = await this.dataGet!.getSectors()
    const result = await selectRunways(this, feed, icao.toUpperCase(), sectors, options?.runwayConfig)
    assertActive(this)
    return result
}

function splitCallsign(callsign: string) {
    const code = callsign.toUpperCase()
    const separator = code.lastIndexOf('_')
    if (separator < 0) return {prefix: code, suffix: ''}
    return {prefix: code.slice(0, separator), suffix: code.slice(separator + 1)}
}

async function matchPositions(
    controller: DatafeedV4Controller,
    lookup: (prefix: string) => Promise<PositionDefinitionCompiled[]>,
) {
    const {prefix: initial, suffix} = splitCallsign(controller.callsign)
    let prefix = initial
    while (prefix) {
        const positions = (await lookup(prefix)).filter(position =>
            position.suffixes.some(value => value.toUpperCase() === suffix) &&
            (position.frequency === undefined || position.frequency === Number(controller.frequency))
        )
        if (positions.length) {
            // A shared callsign represents the parent. A child with its own callsign stays independent.
            const ids = new Set(positions.map(position => position.id))
            return positions.filter(position => !position.resolvedParent?.some(parent => ids.has(parent.id)))
        }
        // Keep exact positions (EKDK_B) ahead of the common position (EKDK).
        // An unconfigured designator such as EKCH_W can still cover EKCH_APP.
        if (/\d$/.test(prefix)) {
            prefix = prefix.slice(0, -1).replace(/_$/, '')
        } else {
            const separator = prefix.lastIndexOf('_')
            if (separator < 0) break
            prefix = prefix.slice(0, separator)
        }
    }
    return []
}

function matchAirport(callsign: string, airports: AirportCompiled[]) {
    const code = callsign.toUpperCase()
    let longest = 0
    let airport: string | undefined
    for (const candidate of airports) {
        for (const prefix of [candidate.icao, ...candidate.prefixes ?? []]) {
            if (prefix.length > longest && code.startsWith(prefix.toUpperCase())) {
                longest = prefix.length
                airport = candidate.icao
            }
        }
    }
    return airport
}

function configurations(area: Area, divisions: Map<string, Division>): Configuration[] {
    const division = divisions.get(area.division)
    if (!division) return []
    const fir = division.firs?.[area.fir]?.configuration
    const subdivision = area.subdivision ? division.subdivisions?.[area.subdivision]?.configuration : undefined
    return [fir, subdivision, division.configuration].filter((config): config is Configuration => !!config)
}

function hasIdentifier(controller: DatafeedV4Controller, identifier: string, frequency?: number) {
    const escaped = identifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const next = frequency === undefined ? '' : '\\s+' + frequency.toFixed(3).replace('.', '\\.') + '(?!\\.\\d)'
    // Match whole identifiers, including multi-word names, without matching BJE inside BJE1.
    const pattern = new RegExp('(?:^|[^A-Z0-9_])' + escaped + next + '(?=$|[^A-Z0-9_])', 'i')
    return pattern.test(controller.text_atis?.join(' ') ?? '')
}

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

function addMode(controller: MappedController, name?: string) {
    if (!name) return
    const modes = controller.mapData.ownership ??= []
    if (!modes.includes(name)) modes.push(name)
}

function assignSector(controller: MappedController, id: string, name?: string) {
    if (!controller.mapData.sectors.includes(id)) controller.mapData.sectors.push(id)
    addMode(controller, name)
}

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

async function matchControllers(source: DataGet, controllers: DatafeedV4Controller[], airports: AirportCompiled[]) {
    const cache = new Map<string, Promise<PositionDefinitionCompiled[]>>()
    function lookup(prefix: string) {
        let entries = cache.get(prefix)
        if (!entries) {
            entries = Promise.resolve(source.getPositionsByPrefix(prefix))
            cache.set(prefix, entries)
        }
        return entries
    }
    const matches = await Promise.all(controllers.map(controller => matchPositions(controller, lookup)))
    const owners: Owners = new Map()
    const mapped = controllers.map((controller, index): MappedController => {
        const positions = [...new Set(matches[index].map(position => position.id))]
        const mapData: ControllerMapping = {positions, sectors: []}
        const airport = matchAirport(controller.callsign, airports)
        if (airport) mapData.airport = airport
        const result = {...controller, mapData}
        for (const id of positions) {
            if (!owners.has(id)) owners.set(id, [])
            owners.get(id)!.push(result)
        }
        return result
    })
    return {mapped, owners, matches}
}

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

async function selectSectorRunways(
    state: OpenMapDataState, feed: RequiredDatafeed, timed: SectorCompiled[], targets: SectorCompiled[], options?: MappingOptions,
) {
    const icaos = new Set(targets.flatMap(sector => runwayRules(sector).map(rule => rule.airport.toUpperCase())))
    const active = new Map<string, string[]>()
    await Promise.all([...icaos].map(async icao => {
        active.set(icao, await selectRunways(state, feed, icao, timed, options?.runwayConfig))
    }))
    return active
}

async function calculateMapping(state: OpenMapDataState, feed: RequiredDatafeed, options?: MappingOptions) {
    const source = state.dataGet!
    const now = new Date()
    const [sectors, airports, divisions] = await Promise.all([
        source.getSectors(), source.getAirports(), source.getDivisions(),
    ])
    const timed = sectors.filter(sector => matchesTime(sector, now))
    const active = await selectSectorRunways(state, feed, timed, timed, options)
    const eligible = timed.filter(sector => matchesRunway(sector, active))
    const activeIds = new Set(eligible.map(sector => sector.id))
    const {mapped, owners, matches} = await matchControllers(source, feed.controllers, airports)
    assertActive(state)
    for (const [index, controller] of mapped.entries()) {
        controller.mapData.positions = controller.mapData.positions.filter(id => {
            const position = matches[index].find(position => position.id === id)!
            return !position.sectors.length || position.sectors.some(sector => activeIds.has(sector))
        })
    }
    const byDivision = new Map(divisions.map(division => [division.code, division]))
    const positionsById = new Map(matches.flat().map(position => [position.id, position]))
    distributeSectors(eligible, byDivision, owners, mapped, positionsById)
    return {mapped, owners, airports, divisions: byDivision}
}

export async function getSectorVolumeIds(
    state: OpenMapDataState, feed: RequiredDatafeed, sector: SectorCompiled, options: MappingOptions,
) {
    const source = state.dataGet!
    const now = new Date()
    if (!matchesTime(sector, now)) return []
    const rules = runwayRules(sector)
    if (rules.length) {
        const timed = (await source.getSectors()).filter(item => matchesTime(item, now))
        const active = await selectSectorRunways(state, feed, timed, [sector], options)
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
    const {owners} = await matchControllers(source, feed.controllers, [])
    const mode = activeRule(sector, sector.id, 'sectors', divisions, owners, sector.resolvedPositions)
    return mode?.rule && 'volumes' in mode.rule ? mode.rule.volumes ?? sector.volumes : sector.volumes
}

export async function mapController<T extends DatafeedV4Controller>(
    this: OpenMapDataState, controller: T, options?: MappingOptions,
): Promise<MappedController<T>> {
    const feed = this.datafeed!
    const controllers = [...feed.controllers]
    const index = controllers.findIndex(item => item.callsign.toUpperCase() === controller.callsign.toUpperCase())
    const target = index === -1 ? controllers.length : index
    controllers[target] = controller
    const {mapped} = await calculateMapping(this, {...feed, controllers}, options)
    return mapped[target] as MappedController<T>
}

export async function mapControllers(this: OpenMapDataState, options?: MappingOptions) {
    return (await calculateMapping(this, this.datafeed!, options)).mapped
}

export async function getAirportOwnership(this: OpenMapDataState, icao: string, options?: MappingOptions) {
    const {mapped, owners, airports, divisions} = await calculateMapping(this, this.datafeed!, options)
    const result = new Set<MappedController>()
    const code = icao.toUpperCase()
    const airport = airports.find(value => value.icao === code)
    if (!airport) return []
    const mode = activeRule(airport, code, 'airports', divisions, owners, airport.resolvedPositions ?? [])
    const local = mapped.filter(controller => controller.mapData.airport === code)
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
