import type {SectorCompiled, TimeConfiguration, TimeConfigurationStart} from "shared/types";
import type {OpenMapDataState, RequiredDatafeed, RunwayConfig} from "../class.ts";
import {getActiveRunways as parseRunways} from "./runway-detection.ts";

function normalizeRunway(name: string) {
    return name.trim().toUpperCase().replace(/^([0-9])([LRC]?)$/, '0$1$2')
}

export function runwayRules(sector: SectorCompiled) {
    return sector.runwayConfigs ?? sector.runwayConfig ?? []
}

export async function selectRunways(
    state: OpenMapDataState, feed: RequiredDatafeed, icao: string,
    sectors: SectorCompiled[], config?: RunwayConfig,
) {
    const supplied = config?.[icao] ?? await state.runwayConfig?.(icao)
    if (supplied) return [...new Set(supplied.map(normalizeRunway))]

    const stations = [icao + '_ATIS', icao + '_A_ATIS', icao + '_D_ATIS']
    const runways = new Set<string>()
    for (const atis of feed.atis) {
        if (!stations.includes(atis.callsign.toUpperCase()) || !atis.text_atis?.length) continue
        const {arrival, departure} = parseRunways(atis.text_atis)
        for (const runway of [...arrival, ...departure]) runways.add(normalizeRunway(runway))
    }
    if (runways.size) return [...runways]

    // A runway-independent sector takes precedence over guessing a runway.
    const rules = sectors.flatMap(runwayRules).filter(rule => rule.airport.toUpperCase() === icao)
    if (!rules.length || rules.some(rule => !rule.runway)) return []
    return [normalizeRunway(rules[0].runway!)]
}

export function matchesRunway(sector: SectorCompiled, active: Map<string, string[]>) {
    const rules = runwayRules(sector)
    return !rules.length || rules.some(rule => {
        const runways = active.get(rule.airport.toUpperCase()) ?? []
        if (!rule.runway) return !runways.length
        const name = normalizeRunway(rule.runway)
        return runways.some(runway => runway === name || (name.length === 2 && runway.startsWith(name)))
    })
}

function minutes(time: TimeConfigurationStart) {
    return time.hour * 60 + (time.minute ?? 0)
}

function inInterval({start, end}: TimeConfiguration, now: Date) {
    const day = (now.getUTCDay() + 6) % 7
    const minute = now.getUTCHours() * 60 + now.getUTCMinutes()
    const from = minutes(start)
    const to = minutes(end)
    if (!start.dateIndex && !end.dateIndex) {
        return from < to ? minute >= from && minute < to : minute >= from || minute < to
    }

    // With only one weekday specified, anchor the other end to the nearest day.
    const overnight = to <= from ? 1 : 0
    const first = start.dateIndex ? start.dateIndex - 1 : end.dateIndex! - 1 - overnight
    const last = end.dateIndex ? end.dateIndex - 1 : first + overnight
    const week = 7 * 1440
    const offset = (day * 1440 + minute - first * 1440 - from + week) % week
    let duration = (last - first) * 1440 + to - from
    if (duration <= 0) duration += first === last ? 1440 : week
    return offset < duration
}

export function matchesTime(sector: SectorCompiled, now: Date) {
    const rules = sector.timeConfigs ?? sector.timeConfig
    return !rules?.length || rules.some(rule => inInterval(rule, now))
}
