import Dexie, {type Table} from "dexie";
import type {AirportCompiled, Country, Division, PositionDefinitionCompiled, SectorCompiled, VolumeCompiled} from "shared/types";
import type {DataResult, OpenMapDataOptions} from "../class.ts";

type Metadata = {version: string, countries: Country[]}
type CombinedEntry = {key: string, volume: VolumeCompiled, used: number}

export class MapDatabase extends Dexie {
    metadata!: Table<Metadata, string>
    airports!: Table<AirportCompiled, string>
    divisions!: Table<Division, string>
    positions!: Table<PositionDefinitionCompiled, string>
    sectors!: Table<SectorCompiled, string>
    volumes!: Table<VolumeCompiled, string>
    combined!: Table<CombinedEntry, string>

    /** Defines the IndexedDB tables and Dexie indexes. Version 2 adds airport prefix lookups. */
    constructor() {
        super('vatsim-map-data')
        this.version(1).stores({
            metadata: '', airports: 'icao', divisions: 'code', positions: 'id,*prefixes',
            sectors: 'id', volumes: 'id', combined: 'key,used',
        })
        this.version(2).stores({airports: 'icao,*prefixes'})
    }

    /** Replaces the map in one transaction or opens the saved version. Returns dataGet methods for targeted lookups. */
    async loadMap(data?: DataResult): Promise<OpenMapDataOptions['dataGet']> {
        const tables = [this.metadata, this.airports, this.divisions, this.positions, this.sectors, this.volumes]
        const metadata = await this.transaction('rw', tables, async () => {
            if (!data) return this.metadata.get('map')
            const divisions = Object.values(data.data.divisions)
            const info = {
                version: data.version,
                countries: divisions.flatMap(division => division.countries ?? []),
            }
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
        return {
            version: metadata.version,
            getCountries: () => metadata.countries,
            getAirport: key => this.airports.get(key),
            getAirportByPrefix: prefix => this.airports.where('prefixes').equalsIgnoreCase(prefix).first(),
            getAirports: () => this.airports.toArray(),
            getDivision: key => this.divisions.get(key),
            getDivisions: () => this.divisions.toArray(),
            getPosition: key => this.positions.get(key),
            getPositions: async ids => ids
                ? (await this.positions.bulkGet(ids)).filter(position => position !== undefined)
                : this.positions.toArray(),
            getPositionsByPrefix: prefix => this.positions.where('prefixes').equalsIgnoreCase(prefix)
                .or('prefixes').startsWithIgnoreCase(prefix + '_').distinct().toArray(),
            getSector: key => this.sectors.get(key),
            getSectors: async ids => ids
                ? (await this.sectors.bulkGet(ids)).filter(sector => sector !== undefined)
                : this.sectors.toArray(),
            getVolume: key => this.volumes.get(key),
            getVolumes: () => this.volumes.toArray(),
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
