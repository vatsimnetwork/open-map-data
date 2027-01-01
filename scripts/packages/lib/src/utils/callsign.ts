import type {DatafeedV4Controller, PositionDefinitionCompiled} from "shared/types";

/** Splits the callsign at the last underscore. EKDK_B_CTR yields the prefix EKDK_B and the suffix CTR. */
export function splitCallsign(callsign: string) {
    const code = callsign.toUpperCase()
    const separator = code.lastIndexOf('_')
    if (separator < 0) return {prefix: code, suffix: ''}
    return {prefix: code.slice(0, separator), suffix: code.slice(separator + 1)}
}

/** Returns the shared lookup key for callsigns and position prefixes such as BOS_11. */
export function basePrefix(value: string) {
    return value.split('_')[0].toUpperCase()
}

/** Checks suffix and frequency, keeping the longest matching prefixes and excluding descendants of a matching parent. */
export function matchPositions(controller: DatafeedV4Controller, candidates: PositionDefinitionCompiled[]) {
    const {prefix, suffix} = splitCallsign(controller.callsign)
    let longest = 0
    const positions = new Map<string, PositionDefinitionCompiled>()
    for (const position of candidates) {
        if (!position.suffixes.some(value => value.toUpperCase() === suffix)) continue
        if (position.frequency !== undefined && position.frequency.toFixed(3) !== controller.frequency) continue

        // A single lookup covers BOS, BOS_1 and BOS_11. Only the longest match wins.
        for (const value of position.prefixes) {
            if (value.length < longest || !prefix.startsWith(value.toUpperCase())) continue
            if (value.length > longest) positions.clear()
            longest = value.length
            positions.set(position.id, position)
        }
    }

    // A shared callsign represents the parent. A child with its own callsign stays independent.
    return [...positions.values()].filter(position => !position.resolvedParent?.some(parent => positions.has(parent.id)))
}
