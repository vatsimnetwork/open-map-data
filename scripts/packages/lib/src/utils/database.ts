import {buildAirportPrefixes, buildPositionPrefixes} from "../../../shared/prefixes.ts";
import Dexie, {type Table} from "dexie";
import type {AirportCompiled, Division, PositionDefinitionCompiled, SectorCompiled, VolumeCompiled} from "shared/types";
import {createMapMetadata, type MapDataTypes, type MapStorage} from "./storage.ts";
import type {DataResult} from "../class.ts";

type Metadata = ReturnType<typeof createMapMetadata>
type CombinedEntry = {key: string, volume: VolumeCompiled, used: number}

export class MapDatabase extends Dexie {
    metadata!: Table<Metadata, string>
    airports!: Table<AirportCompiled, string>
    divisions!: Table<Division, string>
    positions!: Table<PositionDefinitionCompiled, string>
    sectors!: Table<SectorCompiled, string>
    volumes!: Table<VolumeCompiled, string>
    combined!: Table<CombinedEntry, string>

    /** Version 3 replaces raw multi-entry indexes with the same compact lookup tables as the compiler. */
    constructor() {
        super('vatsim-map-data')
        this.version(1).stores({
            metadata: '', airports: 'icao', divisions: 'code', positions: 'id,*prefixes',
            sectors: 'id', volumes: 'id', combined: 'key,used',
        })
        this.version(2).stores({airports: 'icao,*prefixes'})
        this.version(3).stores({airports: 'icao', positions: 'id'}).upgrade(async transaction => {
            const metadata = transaction.table('metadata')
            if (!await metadata.get('map')) return
            await metadata.update('map', {
                positionPrefixes: buildPositionPrefixes(await transaction.table('positions').toArray()),
                airportPrefixes: buildAirportPrefixes(await transaction.table('airports').toArray()),
            })
        })
    }

    /** Replaces the map in one transaction or opens the saved version. Returns dataGet methods for targeted lookups. */
    async loadMap(data?: DataResult): Promise<MapStorage | undefined> {
        const tables = [this.metadata, this.airports, this.divisions, this.positions, this.sectors, this.volumes]
        const metadata = await this.transaction('rw', tables, async () => {
            if (!data) return this.metadata.get('map')
            const divisions = Object.values(data.data.divisions)
            const info = createMapMetadata(data)
            // Replace the entire snapshot so deleted records cannot survive a map update.
            for (const table of tables) await table.clear()
            await this.airports.bulkPut(Object.values(data.airports))
            await this.divisions.bulkPut(divisions)
            await this.positions.bulkPut(Object.values(data.data.positions))
            await this.sectors.bulkPut(Object.values(data.data.sectors))
            await this.volumes.bulkPut(Object.values(data.volumes))
            await this.metadata.put(info, 'map')
            return info
        })
        if (!metadata) return
        const tablesByType: {[K in keyof MapDataTypes]: Table<MapDataTypes[K], string>} = {
            airports: this.airports,
            divisions: this.divisions,
            positions: this.positions,
            sectors: this.sectors,
            volumes: this.volumes,
        }
        return {
            ...metadata,
            get(type, keys) {
                const table = tablesByType[type]
                return keys ? table.bulkGet(keys) : table.toArray()
            },
        }
    }

    /** Reads a cached outline and updates its last access time. */
    async getCombined(key: string) {
        const entry = await this.combined.get(key)
        if (!entry) return
        await this.combined.update(key, {used: Date.now()})
        return entry.volume
    }

    /** Stores an outline and evicts the least recently used entries above the 500-entry limit. */
    async setCombined(key: string, volume: VolumeCompiled) {
        await this.transaction('rw', this.combined, async () => {
            await this.combined.put({key, volume, used: Date.now()})
            const excess = await this.combined.count() - 500
            if (excess > 0) await this.combined.orderBy('used').limit(excess).delete()
        })
    }
}
