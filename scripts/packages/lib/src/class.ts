import type {
    AirportCompiled, Country,
    DatafeedV3, DatafeedV4, DatafeedV4Controller,
    Division,
    PositionDefinitionCompiled,
    SectorCompiled,
    VolumeCompiled
} from "shared/types";
import {defu} from "defu";
import {OpenMapDataError} from "./utils/error.ts";
import {fetchDatafeed} from "./utils/datafeed.ts";
import {getAirportsPrefixesMap, getPositionsPrefixesMap, init} from "./utils/init.ts";

import {getAirportCountry, getAirportOwnership, getActiveRunways, mapController, mapControllers, type ControllerMapping} from "./utils/mapping.ts";
import {getVolumesForSector} from "./utils/volumes.ts";
import type {MapDatabase} from "./utils/database.ts";
import type {CombinedWorker} from "./utils/combined-worker.ts";

export interface CachedCombinedData {
    volumes: VolumeCompiled[];
}

type MaybePromise<T> = T | PromiseLike<T>;

export interface DataResult {
    version: string
    airports: Record<string, AirportCompiled>
    data: {
        divisions: Record<string, Division>
        positions: Record<string, PositionDefinitionCompiled>
        sectors: Record<string, SectorCompiled>
    }
    volumes: Record<string, VolumeCompiled>
}

export type RequiredDatafeed = Pick<DatafeedV3 | DatafeedV4, 'controllers' | 'atis'>
export interface StoredDatafeed {
    controllers: Map<string, DatafeedV4Controller>
    atis: RequiredDatafeed['atis']
}
export type RunwayConfig = Record<string, string[]>

export interface OpenMapDataOptions {
    /** Reuse the mapping for the current feed and map version. Defaults to true. */
    cacheMapData?: boolean
    runwayConfig?: (icao: string) => MaybePromise<string[] | undefined>
    /**
     * @description will automatically create IndexedDB to cache data during initialization
     * @default false
     */
    browserIDBCache?: boolean;
    /**
     * @description Required unless using localConfig or browserIDBCache.
     * @note This option is designed such way so you don't store everything in memory - you shall use Redis/anything else (SSR) or IDB/API (CSR) so you don't store unnecessary data
     */
    dataGet?: {
        version: string
        /** Return the application's current mapping by callsign. Takes precedence over the built-in cache. */
        getMapData?: (callsigns: string[]) => MaybePromise<ReadonlyMap<string, ControllerMapping>>
        getCountries: () => Country[]
        getAirport: (key: string) => MaybePromise<AirportCompiled | null | undefined>
        getAirportByPrefix: (prefix: string) => MaybePromise<AirportCompiled | null | undefined>
        getAirports: () => MaybePromise<AirportCompiled[]>
        getDivision: (key: string) => MaybePromise<Division | null | undefined>
        getDivisions: () => MaybePromise<Division[]>
        getPosition: (key: string) => MaybePromise<PositionDefinitionCompiled | null | undefined>
        getPositions: (ids?: string[]) => MaybePromise<PositionDefinitionCompiled[]>
        /** All positions sharing the part before the first underscore, e.g. BOS, BOS_1 and BOS_11. */
        getPositionsByPrefix: (prefix: string) => MaybePromise<PositionDefinitionCompiled[]>
        getSector: (key: string) => MaybePromise<SectorCompiled | null | undefined>
        getSectors: (ids?: string[]) => MaybePromise<SectorCompiled[]>
        getVolume: (key: string) => MaybePromise<VolumeCompiled | null | undefined>
        getVolumes: () => MaybePromise<VolumeCompiled[]>
    }
    /**
     * @description This method can ONLY be used on server side, and will have no effect when used in browser. This method will also do nothing if there is nothing to update
     * @note This is a placeholder yet
     */
    dataFetchOptions?: {
        /**
         * @description Will automatically update Open Map Data (server side only)
         * @default true when this object is set to anything other than undefined
         */
        autoUpdate?: boolean;
        /**
         * @default once per hour
         */
        updateCheckInterval?: number;
        /**
         * @description Directory to store files. When empty, you are expected to handle this instead via onUpdate hook
         */
        dir?: string;
        onUpdate?: (data: DataResult) => MaybePromise<unknown>
    }
    /**
     * @description to use generated config from this repository
     * @internal
     */
    localConfig?: boolean
    /**
     * @default 3
     */
    datafeedVersion?: 3 | 4;
    /**
     * @description Will automatically fetch datafeed according to a version set in datafeedVersion.
     * @default false
     */
    autoFetchDatafeed?: boolean | {
        /**
         * @description Will automatically update datafeed (server side only). On client side you must use datafeed function
         * @default true when this object is set to anything other than undefined. When false or client-side, interval will be used to check data from datafeed function
         */
        autoUpdate?: boolean;
        /**
         * @default 5000
         */
        interval?: number;
        /**
         * @default automatically assigned based on version
         */
        url?: string;
        onFetch?: (data: DatafeedV4 | DatafeedV3) => MaybePromise<unknown>
    }
    /**
     * @description pass datafeed manually
     */
    datafeed?: () => RequiredDatafeed;
    /**
     * @description will automatically convert old VATSpy and SimAware TRACON data to a new dataset unless new dataset already has such data
     * @note this will default to false in future versions
     * @default true
     */
    useLegacyData?: boolean;
    /**
     * @description will combine dataset based on passed altitude unless 000-999 polygon exists for passed rules
     */
    combinedOptions?: {
        /** Default for getVolumesForSector(). Combining is always on demand. */
        autoCombine?: boolean;
        /**
         * @description will automatically create IndexedDB to cache combined config. In case this is true getCachedData will only be used server-side
         */
        browserIDBCache?: boolean;
        /** @default true */
        useWorker?: boolean;
        getCachedData?: (key: string) => MaybePromise<CachedCombinedData | null | undefined>;
        setCachedData?: (key: string, data: CachedCombinedData) => MaybePromise<void>;
    }
}

export type OpenMapDataState = Omit<OpenMapDataOptions, 'datafeed' | 'datafeedVersion' | 'autoFetchDatafeed' | 'useLegacyData'> &
    Required<Pick<OpenMapDataOptions, 'datafeedVersion' | 'autoFetchDatafeed' | 'useLegacyData'>>
    & {
    init: boolean;
    /**
     * @internal
     */
    localData?: DataResult
    localDatafeed: OpenMapDataOptions['datafeed']
    datafeed: StoredDatafeed | null
    mapDataCache?: {version: string, result: Promise<ReadonlyMap<string, ControllerMapping>>}
    datafeedInterval?: ReturnType<typeof setInterval>
    datafeedRequest?: Promise<RequiredDatafeed>
    datafeedAbortController?: AbortController
    initPromise?: Promise<void>
    countries?: {version: string, prefixes: Map<string, string>}
    database?: MapDatabase
    combinedWorker?: CombinedWorker
    combinedRequests?: Map<string, Promise<VolumeCompiled>>
}

let activeInstance: OpenMapDataState | undefined

/** Checks that the instance is still active. A caller may have called destroy() while an asynchronous operation was pending. */
export function assertActive(state: OpenMapDataState) {
    if (activeInstance !== state) throw new OpenMapDataError('Only one OpenMapData instance can be present at the same time')
}

/** Binds a utility to the instance and checks that the map is ready. init can run before the map is loaded. */
export function callUtil<F extends (...args: any[]) => any>(options: {
    state: OpenMapDataState,
    skipInitCheck?: boolean
}, func: F): (...args: Parameters<F>) => ReturnType<F> {
  return (...args: Parameters<F>) => {
      assertActive(options.state)
      if (!options.state.init && !options.skipInitCheck) throw new OpenMapDataError('You must call .init before calling anything else');
      return func.call(options.state, ...args)
  }
}

/** Creates the single active library instance. Call init() to load the map and start polling. */
export function initOpenMapData(options: OpenMapDataOptions) {
    if (activeInstance) {
        throw new OpenMapDataError('Call destroy() on the previous OpenMapData instance before calling initOpenMapData() again')
    }

    const {datafeed: localDatafeed, ...settings} = options
    const state: OpenMapDataState = {
        ...defu(settings, {
            datafeedVersion: 3 as const,
            autoFetchDatafeed: false,
            useLegacyData: true,
        }),
        init: false,
        localDatafeed,
        datafeed: null,
    }
    activeInstance = state

    return {
        init: callUtil({state, skipInitCheck: true}, init),
        /** Stops polling, cancels pending work, closes the database and releases data references. Safe to call more than once. */
        destroy() {
            if (activeInstance !== state) return
            activeInstance = undefined
            clearInterval(state.datafeedInterval)
            state.datafeedInterval = undefined
            state.init = false
            state.datafeed = null
            state.mapDataCache = undefined
            state.localDatafeed = undefined
            state.datafeedAbortController?.abort()
            state.combinedWorker?.destroy()
            state.database?.close()
            state.countries = undefined
            state.localData = undefined
            state.dataGet = undefined
        },
        data: {
            getPositionsPrefixesMap: callUtil({state}, getPositionsPrefixesMap),
            getAirportsPrefixesMap: callUtil({state}, getAirportsPrefixesMap),
        },
        fetchDatafeed: callUtil({state}, fetchDatafeed),
        mapController: callUtil({state}, mapController),
        mapControllers: callUtil({state}, mapControllers),
        getAirportOwnership: callUtil({state}, getAirportOwnership),
        getAirportCountry: callUtil({state}, getAirportCountry),
        getActiveRunways: callUtil({state}, getActiveRunways),
        getVolumesForSector: callUtil({state}, getVolumesForSector),
    }
}
