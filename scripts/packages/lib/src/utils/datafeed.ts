import type {DatafeedV3, DatafeedV4} from "shared/types";
import {assertActive, type OpenMapDataState, type RequiredDatafeed} from "../class.ts";
import {OpenMapDataError} from "./error.ts";

const DATAFEED_URLS = {
    3: 'https://data.vatsim.net/v3/vatsim-data.json',
    4: 'https://data-dev.vatsim.net/v4/vatsim-data',
}

export function setDatafeed(this: OpenMapDataState, data: RequiredDatafeed) {
    if (!Array.isArray(data?.controllers) || !Array.isArray(data.atis)) {
        throw new OpenMapDataError('Invalid datafeed: expected controllers and atis arrays')
    }
    this.datafeed = {
        controllers: new Map(data.controllers.map(controller => [controller.callsign.toUpperCase(), controller])),
        atis: data.atis,
    }
    this.mapDataCache = undefined
}

/** Refreshes the controller and ATIS snapshot. Concurrent callers share one request. A successful refresh invalidates the mapping cache. */
export function fetchDatafeed(this: OpenMapDataState): Promise<RequiredDatafeed> {
    const previous = this.datafeed
    this.datafeedRequest ??= Promise.resolve().then(async () => {
        assertActive(this)
        const settings = this.autoFetchDatafeed
        const options = typeof settings === 'object' ? settings : undefined
        const remote = typeof window === 'undefined' && settings

        let data: RequiredDatafeed
        let responseData: DatafeedV3 | DatafeedV4 | undefined
        if (this.localDatafeed) {
            if (remote && options?.autoUpdate !== false) {
                throw new OpenMapDataError('Use either datafeed or automatic datafeed updates')
            }
            data = this.localDatafeed()
        } else {
            if (!remote) throw new OpenMapDataError('Use setDatafeed() or enable server-side autoFetchDatafeed')
            this.datafeedAbortController = new AbortController()
            const response = await fetch(options?.url ?? DATAFEED_URLS[this.datafeedVersion], {
                signal: this.datafeedAbortController.signal,
            })
            if (!response.ok) throw new OpenMapDataError(`Datafeed request failed: HTTP ${response.status}`)
            responseData = await response.json() as DatafeedV3 | DatafeedV4
            data = responseData
        }

        assertActive(this)
        // A manual update made during a network request takes precedence.
        if (this.datafeed !== previous) return {controllers: data.controllers, atis: data.atis}
        setDatafeed.call(this, data)

        if (responseData && options?.onFetch) {
            try {
                Promise.resolve(options.onFetch(responseData)).catch(console.error)
            } catch (error) {
                console.error(error)
            }
        }
        return {controllers: data.controllers, atis: data.atis}
    }).finally(() => {
        this.datafeedAbortController = undefined
        this.datafeedRequest = undefined
    })
    return this.datafeedRequest
}
