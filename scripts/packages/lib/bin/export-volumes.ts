import {rename, unlink, writeFile} from "node:fs/promises";
import {randomUUID} from "node:crypto";
import type {Feature, Polygon, MultiPolygon} from "geojson";
import type {VolumePropertiesCompiled} from "shared/types";
import {initOpenMapData} from "../src/index.ts";

type ExportFeature = Feature<Polygon | MultiPolygon, VolumePropertiesCompiled & {
    sectorIds: string[]
    callsigns: string[]
}>

/** Validates the optional altitude in feet. Omitting it selects the overview mode. */
function parseAltitude(args: string[]) {
    if (!args.length) return null
    const altitude = Number(args[0])
    if (args.length !== 1 || !args[0].trim() || !Number.isFinite(altitude) || altitude < 0) {
        throw new Error('Usage: yarn workspace vatsim-map-data export-volumes [altitude in feet]')
    }
    return altitude
}

/** Loads the map and feed, collects volumes for active sectors and atomically replaces volumes.geojson after a successful calculation. */
async function exportVolumes(altitude: number | null) {
    const map = initOpenMapData({
        localConfig: true,
        autoFetchDatafeed: {interval: 2147483647},
        combinedOptions: {autoCombine: true},
    })
    try {
        await map.init()
        const sectors = new Map<string, Set<string>>()
        for (const controller of await map.mapControllers()) {
            for (const id of controller.mapData.sectors) {
                if (!sectors.has(id)) sectors.set(id, new Set())
                sectors.get(id)!.add(controller.callsign)
            }
        }

        const features = new Map<string, ExportFeature>()
        for (const [sectorId, callsigns] of sectors) {
            const collection = await map.getVolumesForSector(sectorId, {altitude})
            for (const volume of collection.features) {
                const id = String(volume.id)
                const previous = features.get(id)
                if (previous) {
                    previous.properties.sectorIds.push(sectorId)
                    previous.properties.callsigns = [...new Set([...previous.properties.callsigns, ...callsigns])]
                } else {
                    features.set(id, {
                        ...volume,
                        properties: {...volume.properties, sectorIds: [sectorId], callsigns: [...callsigns]},
                    })
                }
            }
        }

        const file = 'volumes.geojson'
        const temporary = file + '.' + randomUUID() + '.tmp'
        const collection = {type: 'FeatureCollection', features: [...features.values()]}
        try {
            await writeFile(temporary, JSON.stringify(collection))
            await rename(temporary, file)
        } catch (error) {
            await unlink(temporary).catch(() => {})
            throw error
        }
        console.log('Wrote ' + features.size + ' features to ' + file)
    } finally {
        map.destroy()
    }
}

try {
    await exportVolumes(parseAltitude(process.argv.slice(2)))
} catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
}
