import type {
    AirportCompiled, Configuration, DatafeedV4Controller, Division, ExtensionDefaults, ExtensionMapping,
    PositionDefinitionCompiled, SectorCompiled,
} from "shared/types";
import {splitCallsign} from "./callsign.ts";
import type {MappedController} from "./mapping.ts";

type Area = Pick<SectorCompiled, 'division' | 'subdivision' | 'fir'>
export type Owners = Map<string, MappedController[]>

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

/** Iterate only rules for this airport or sector, in configuration priority order. */
export function* ownershipRules(area: AirportCompiled | SectorCompiled, divisions: Map<string, Division>) {
    for (const config of configurations(area, divisions)) {
        for (const [name, rules] of Object.entries(config.ownership ?? {})) {
            if ('icao' in area) {
                const rule = rules.airports?.[area.icao]
                if (rule) yield {name, rule, volumes: undefined}
            } else {
                const rule = rules.sectors?.[area.id]
                if (rule) yield {name, rule, volumes: rule.volumes}
            }
        }
    }
}

/** Selects the first rule announced in ATIS by one of its eligible owners. */
export function activeRule(area: AirportCompiled | SectorCompiled, divisions: Map<string, Division>, owners: Owners) {
    for (const {name, rule, volumes} of ownershipRules(area, divisions)) {
        const positions = (rule.positions ? rule.resolvedPositions : area.resolvedPositions) ?? []
        const announced = positions.some(position =>
            owners.get(position.id)?.some(controller => hasIdentifier(controller, name))
        )
        if (announced) return {name, positions, overridesPositions: !!rule.positions, volumes}
    }
}

/** Adds the active mode to mapData.ownership once. */
export function addMode(controller: MappedController, name?: string) {
    if (!name) return
    const modes = controller.mapData.ownership ??= []
    if (!modes.includes(name)) modes.push(name)
}

/** Records the sector ID and active mode. Multiple ownership paths can lead to the same sector. */
function assignSector(controller: MappedController, id: string, name?: string) {
    if (!controller.mapData.sectors.includes(id)) controller.mapData.sectors.push(id)
    addMode(controller, name)
}

interface AssignmentContext {
    divisions: Map<string, Division>
    owners: Owners
    controllers: MappedController[]
    positionsById: Map<string, PositionDefinitionCompiled>
}

function matchExtension(
    sector: SectorCompiled, context: AssignmentContext, settings: ExtensionDefaults, mapping: ExtensionMapping,
) {
    const {prefixes, suffixes, frequencyRequired, showExtensionFrequency} = settings
    const {frequency} = mapping
    if (frequencyRequired && frequency === undefined) return

    for (const controller of context.controllers) {
        if (!controller.text_atis?.length) continue
        const positions = controller.mapData.positions
        if (positions.length && !positions.some(id => context.positionsById.get(id)?.division === sector.division)) continue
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

/** The first matching extension in configuration order wins. */
function extensionOwner(sector: SectorCompiled, context: AssignmentContext) {
    for (const config of configurations(sector, context.divisions)) {
        for (const extension of config.extensions ?? []) {
            const settings = {...config.extensionsDefaults, ...extension}
            for (const mapping of extension.mapping ?? []) {
                if (!mapping.sectors.some(ref => (typeof ref === 'string' ? ref : ref.id) === sector.id)) continue
                const owner = matchExtension(sector, context, settings, mapping)
                if (owner) return owner
            }
        }
    }
}

function assignExtension(sector: SectorCompiled, context: AssignmentContext, name?: string) {
    const extension = extensionOwner(sector, context)
    if (!extension) return
    const {controller, frequency} = extension
    assignSector(controller, sector.id, name)
    const data = controller.mapData
    data.extended ??= {}
    data.extended[sector.id] = controller.callsign
    if (frequency !== undefined) {
        data.sectorFrequencies ??= {}
        data.sectorFrequencies[sector.id] = frequency
    }
}

/** Assigns each sector to the first available owner or an extension. Gives fallback sectors only to controllers with no primary assignments. */
export function distributeSectors(sectors: SectorCompiled[], context: AssignmentContext) {
    const {divisions, owners, positionsById} = context
    const backups = new Map<MappedController, Array<{id: string, name?: string}>>()
    for (const sector of sectors) {
        const mode = activeRule(sector, divisions, owners)
        const positions = mode?.positions ?? sector.resolvedPositions
        const winner = positions.find(position => owners.has(position.id))
        if (winner) {
            for (const controller of owners.get(winner.id)!) assignSector(controller, sector.id, mode?.name)
        } else {
            assignExtension(sector, context, mode?.name)
        }

        // A parent is a backup only if a descendant took the sector. An EVENT can
        // also displace the original owners, who remain eligible as backups.
        const primary = winner && positionsById.get(winner.id)
        const fallback = primary?.resolvedParent?.filter(parent => positions.some(ref => ref.id === parent.id)) ?? []
        if (mode?.overridesPositions) fallback.push(...sector.resolvedPositions)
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

/** Finds additional sectors referenced by ownership modes and extensions mentioned in ATIS. Skips IDs already requested. */
export function extraSectorIds(divisions: Map<string, Division>, controllers: DatafeedV4Controller[], known: Set<string>) {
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
