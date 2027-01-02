import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {initOpenMapData, type OpenMapDataOptions} from "./index.ts";
import {OpenMapDataError} from "./utils/error.ts";

const dataGet = {version: '1', get: () => []} satisfies OpenMapDataOptions['dataGet']
const feed = {controllers: [], atis: []}
const response = () => Response.json(feed)
let instance: ReturnType<typeof initOpenMapData>

beforeEach(() => {
    vi.useFakeTimers()
    vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
    instance?.destroy()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
})

it('reads the local provider once without polling', async () => {
    const datafeed = vi.fn(() => feed)
    for (const browser of [false, true]) {
        if (browser) vi.stubGlobal('window', {})
        instance = initOpenMapData({dataGet, datafeed, autoFetchDatafeed: {autoUpdate: browser, interval: 100}})
        await instance.init()
        expect(datafeed).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(100)
        expect(datafeed).toHaveBeenCalledTimes(1)
        expect(vi.getTimerCount()).toBe(0)
        instance.destroy()
        expect(vi.getTimerCount()).toBe(0)
        datafeed.mockClear()
    }
})

it('supports manual updates without a provider, network requests or timers', async () => {
    const request = vi.fn()
    vi.stubGlobal('fetch', request)
    for (const browser of [false, true]) {
        if (browser) vi.stubGlobal('window', {})
        instance = initOpenMapData({dataGet})
        await instance.init()
        expect(await instance.mapControllers()).toEqual([])
        expect(() => instance.setDatafeed({...feed, atis: null!})).toThrow('Invalid datafeed')
        instance.setDatafeed(feed)
        expect(vi.getTimerCount()).toBe(0)
        expect(request).not.toHaveBeenCalled()
        instance.destroy()
        expect(() => instance.setDatafeed(feed)).toThrow(OpenMapDataError)
    }
})

it('fetches once without a timer when autoUpdate is disabled', async () => {
    const request = vi.fn(response)
    vi.stubGlobal('fetch', request)
    instance = initOpenMapData({dataGet, autoFetchDatafeed: {autoUpdate: false}})
    await instance.init()
    expect(request).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    await instance.fetchDatafeed()
    expect(request).toHaveBeenCalledTimes(2)
})

it('keeps a manual update when an earlier fetch finishes late', async () => {
    const pending = Promise.withResolvers<Response>()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response()).mockReturnValueOnce(pending.promise))
    const onFetch = vi.fn()
    instance = initOpenMapData({dataGet, autoFetchDatafeed: {autoUpdate: false, onFetch}})
    await instance.init()
    const refresh = instance.fetchDatafeed()
    await Promise.resolve()
    instance.setDatafeed(feed)
    pending.resolve(Response.json({controllers: [{callsign: 'OLD_CTR'}], atis: []}))
    await refresh
    expect(await instance.mapControllers()).toEqual([])
    expect(onFetch).toHaveBeenCalledTimes(1)
})

it('rejects invalid settings without starting a timer', async () => {
    for (const options of [{datafeed: () => feed, autoFetchDatafeed: true}, {autoFetchDatafeed: {interval: 0}}]) {
        instance = initOpenMapData({dataGet, ...options})
        await expect(instance.init()).rejects.toThrow()
        expect(vi.getTimerCount()).toBe(0)
        instance.destroy()
    }
    vi.stubGlobal('window', {})
    instance = initOpenMapData({dataGet, autoFetchDatafeed: true})
    await expect(instance.init()).rejects.toThrow('setDatafeed')
})

it('isolates callback failures and continues polling without waiting for callbacks', async () => {
    const error = new Error('callback')
    const onFetch = vi.fn()
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockImplementationOnce(() => { throw error })
        .mockRejectedValueOnce(error)
    const request = vi.fn(response)
    vi.stubGlobal('fetch', request)
    instance = initOpenMapData({dataGet, autoFetchDatafeed: {onFetch}})
    await instance.init()
    expect(request).toHaveBeenCalledWith('https://data.vatsim.net/v3/vatsim-data.json', expect.anything())
    await vi.advanceTimersByTimeAsync(10000)
    expect(onFetch).toHaveBeenCalledTimes(3)
    expect(console.error).toHaveBeenCalledTimes(2)
})

it('returns only controllers and ATIS while onFetch receives the original response', async () => {
    const full = {...feed, pilots: [{cid: 123}]}
    const onFetch = vi.fn()
    vi.stubGlobal('fetch', () => Response.json(full))
    instance = initOpenMapData({dataGet, autoFetchDatafeed: {onFetch}})
    await instance.init()
    expect(await instance.fetchDatafeed()).toEqual(feed)
    expect(onFetch).toHaveBeenCalledWith(full)
})

it('retries failed initialization and shares in-flight requests', async () => {
    const pending = Promise.withResolvers<Response>()
    const request = vi.fn()
        .mockResolvedValueOnce(new Response(null, {status: 503}))
        .mockResolvedValueOnce(response())
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(Response.json({}))
        .mockResolvedValueOnce(response())
    vi.stubGlobal('fetch', request)
    instance = initOpenMapData({dataGet, datafeedVersion: 4, autoFetchDatafeed: true})
    await expect(instance.init()).rejects.toThrow('503')
    await Promise.all([instance.init(), instance.init()])
    expect(request).toHaveBeenCalledWith('https://data-dev.vatsim.net/v4/vatsim-data', expect.anything())
    expect(vi.getTimerCount()).toBe(1)
    const manual = instance.fetchDatafeed()
    expect(instance.fetchDatafeed()).toBe(manual)
    await vi.advanceTimersByTimeAsync(5000)
    expect(request).toHaveBeenCalledTimes(3)
    pending.resolve(response())
    await expect(manual).resolves.toEqual(feed)
    await vi.advanceTimersByTimeAsync(10000)
    expect(console.error).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledTimes(5)
})

it('blocks duplicate instances and ignores late responses after destroy', async () => {
    const pending = Promise.withResolvers<Response>()
    const request = vi.fn(() => pending.promise)
    const onFetch = vi.fn()
    vi.stubGlobal('fetch', request)
    instance = initOpenMapData({dataGet, autoFetchDatafeed: {url: '/custom', onFetch}})
    const old = instance
    expect(() => initOpenMapData({})).toThrow('destroy()')
    const init = old.init()
    await Promise.resolve()
    expect(request).toHaveBeenCalledWith('/custom', expect.anything())
    const {signal} = vi.mocked(fetch).mock.calls[0][1]!
    old.destroy()
    expect(signal?.aborted).toBe(true)
    instance = initOpenMapData({dataGet, datafeed: () => feed})
    await instance.init()
    old.destroy()
    expect(() => old.init()).toThrow(OpenMapDataError)
    pending.resolve(response())
    await expect(init).rejects.toThrow(OpenMapDataError)
    expect(onFetch).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    expect(() => initOpenMapData({})).toThrow('destroy()')
})
