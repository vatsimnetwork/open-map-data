import type {AirportCompiled, PositionDefinitionCompiled} from "shared/types";

export interface PrefixIndexes {
    positionPrefixes: Record<string, string[]>
    airportPrefixes: Record<string, string>
}

/** BOS, BOS_1 and BOS_11 belong to the same lookup group. */
export function basePrefix(value: string) {
    return value.split('_')[0].toUpperCase()
}

export function buildPositionPrefixes(positions: Iterable<PositionDefinitionCompiled>) {
    const index: PrefixIndexes['positionPrefixes'] = Object.create(null)
    for (const position of positions) {
        for (const key of new Set(position.prefixes.map(basePrefix))) {
            index[key] ??= []
            index[key].push(position.id)
        }
    }
    return index
}

/** ICAOs are already primary keys. Only additional aliases need an index. */
export function buildAirportPrefixes(airports: Iterable<AirportCompiled>) {
    const index: PrefixIndexes['airportPrefixes'] = Object.create(null)
    for (const airport of airports) {
        for (const prefix of airport.prefixes ?? []) index[prefix.toUpperCase()] = airport.icao
    }
    return index
}
