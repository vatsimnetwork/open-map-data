import {afterEach, expect, it, vi} from "vitest";
import type {DatafeedV4Controller, PositionDefinitionCompiled, SectorCompiled, VolumeCompiled} from "shared/types";
import {createMapMetadata, createMemoryStorage, initOpenMapData, type DataResult, type OpenMapDataOptions, type RequiredDatafeed} from "./index.ts";

let map: ReturnType<typeof initOpenMapData>

afterEach(() => {
    map?.destroy()
    vi.useRealTimers()
})

function controller(callsign: string, text_atis: string[] = []): DatafeedV4Controller & {text_atis: string[]} {
    return {callsign, text_atis, frequency: '120.350', cid: 1, name: '', server: '', facility: 6, rating: 1, logon_time: '', last_updated: ''}
}

const area = {division: 'D', fir: 'F'}
function position(id: string, prefix: string, sectors: string[], parents: string[] = []): PositionDefinitionCompiled {
    return {...area, id, prefixes: [prefix], suffixes: ['CTR'], sectors, resolvedParent: parents.map(id => ({id}))}
}

function sector(id: string, owners: string[]): SectorCompiled {
    return {...area, id, positions: [{id: owners[0]}], resolvedPositions: owners.map(id => ({id})), volumes: [id]}
}

function fixture(): DataResult {
    return {
        version: '1',
        airports: {
            TEST: {...area, icao: 'TEST', name: 'Test', prefixes: ['AAA'], coordinate: [0, 0],
                resolvedPositions: [{id: 'child'}, {id: 'parent'}]},
        },
        data: {
            divisions: {D: {code: 'D', region: '', name: '', firs: {}, configuration: {},
                countries: [{name: 'A', prefixes: ['T']}, {name: 'B', prefixes: ['TE']}]}},
            positions: {
                parent: position('parent', 'BOS', ['one', 'two']),
                child: position('child', 'BOS_11', ['one'], ['parent']),
                other: position('other', 'OTHER', ['two'], ['parent']),
            },
            sectors: {one: sector('one', ['child', 'parent']), two: sector('two', ['other', 'parent'])},
        },
        volumes: {},
    }
}

async function setup(data: DataResult, controllers: DatafeedV4Controller[], options: OpenMapDataOptions = {}, atis: RequiredDatafeed['atis'] = []) {
    map = initOpenMapData({dataGet: createMemoryStorage(data), ...options})
    await map.init()
    map.setDatafeed({controllers, atis})
}

it('builds compact prefix indexes once per external map version and returns independent copies', async () => {
    const data = fixture()
    data.data.positions.child.prefixes.push('bos_12')
    data.airports.TEST.prefixes = ['bos_11']
    const source = createMemoryStorage(data)
    delete source.positionPrefixes
    delete source.airportPrefixes
    const get = vi.spyOn(source, 'get')
    await setup(data, [controller('BOS_11_CTR')], {dataGet: source})
    expect(get).not.toHaveBeenCalled()

    const [ids, aliases, mapped] = await Promise.all([
        map.data.getPositionsPrefixesMap(), map.data.getAirportsPrefixesMap(), map.mapControllers(),
    ])
    expect(ids).toEqual({BOS: ['parent', 'child'], OTHER: ['other']})
    expect(aliases).toEqual({BOS_11: 'TEST'})
    expect(mapped[0].mapData).toEqual({airport: 'TEST', positions: ['child'], sectors: ['one']})
    ids.BOS.length = 0
    delete aliases.BOS_11
    expect((await map.data.getPositionsPrefixesMap()).BOS).toEqual(['parent', 'child'])
    expect(await map.data.getAirportsPrefixesMap()).toEqual({BOS_11: 'TEST'})
    expect(get.mock.calls.filter(([type]) => type === 'positions')).toEqual([
        ['positions', undefined], ['positions', ['parent', 'child']],
    ])
    const scans = () => get.mock.calls.filter(([type, keys]) => type === 'airports' && !keys)
    expect(scans()).toHaveLength(1)

    data.airports.TEST.prefixes = ['new']
    source.version = '2'
    expect(await map.data.getAirportsPrefixesMap()).toEqual({NEW: 'TEST'})
    expect(scans()).toHaveLength(2)
})

it('uses supplied prefix IDs without scanning external collections', async () => {
    const data = fixture()
    const source = createMemoryStorage(data)
    source.positionPrefixes = {BOS: ['child']}
    source.airportPrefixes = {BOS_11: 'TEST'}
    const get = vi.spyOn(source, 'get')
    await setup(data, [controller('BOS_11_CTR')], {dataGet: source})
    expect((await map.mapControllers())[0].mapData.airport).toBe('TEST')
    expect(get).toHaveBeenCalledWith('positions', ['child'])
    expect(get.mock.calls.every(([, keys]) => keys?.length)).toBe(true)
    expect(await map.data.getPositionsPrefixesMap()).toEqual(source.positionPrefixes)
    expect(await map.data.getAirportsPrefixesMap()).toEqual(source.airportPrefixes)
})

it('reads an asynchronous store in batches and handles missing records in key order', async () => {
    const data = fixture()
    data.data.sectors.one.volumes = ['low', 'high']
    data.volumes = {low: volume('low', 0, 100), high: volume('high', 100, 999)}
    const storage = createMemoryStorage(data)
    const source: NonNullable<OpenMapDataOptions['dataGet']> = {
        ...createMapMetadata(data),
        async get(type, keys) {
            if (!keys) throw new Error('Unexpected full collection read')
            return storage.get(type, keys)
        },
    }
    const get = vi.spyOn(source, 'get')
    await setup(data, [], {dataGet: source})
    expect(map.getAirportCountry('TEST')).toBe('B')
    expect((await map.getVolumesForSector('one', {altitude: 12000})).features[0].id).toBe('high')
    expect(get).toHaveBeenCalledWith('volumes', ['low', 'high'])
    delete data.volumes.low
    await expect(map.getVolumesForSector('one', {altitude: 12000})).rejects.toThrow('Missing volume low')
})

it('keeps equivalent relief controllers and uses backup sectors only when fully displaced', async () => {
    const controllers = ['BOS_111_CTR', 'BOS_11_CTR', 'BOS_1_CTR'].map(name => controller(name))
    await setup(fixture(), controllers)
    const result = await map.mapControllers()
    expect(result.map(item => item.mapData.sectors)).toEqual([['one'], ['one'], ['two']])
    expect(result[0].mapData.positions).toEqual(['child'])
    expect(result[0]).toEqual({...controllers[0], mapData: {positions: ['child'], sectors: ['one']}})
    expect(await map.mapController(controllers[0])).toEqual(result[0])
    controllers.push(controller('OTHER_CTR'))
    map.setDatafeed({controllers, atis: []})
    expect((await map.mapController(controllers[2])).mapData.sectors).toEqual(['one', 'two'])
})

it('shares a mapping across airport requests, refreshes it with the feed and isolates caller mutations', async () => {
    const data = fixture()
    const source = createMemoryStorage(data)
    const get = vi.spyOn(source, 'get')
    const positions = () => get.mock.calls.filter(([type]) => type === 'positions')
    const controllers = [controller('BOS_11_CTR')]
    await setup(data, controllers, {dataGet: source})
    const [mapped, owners] = await Promise.all([map.mapControllers(), map.getAirportOwnership('TEST')])
    expect(owners[0].mapData.sectors).toEqual(['one'])
    mapped[0].mapData.sectors.length = 0
    expect((await map.getAirportOwnership('TEST'))[0].mapData.sectors).toEqual(['one'])
    expect((await map.mapController(controllers[0])).mapData.sectors).toEqual(['one'])
    expect(positions()).toHaveLength(1)

    controllers[0] = controller('OTHER_CTR')
    map.setDatafeed({controllers, atis: []})
    expect((await map.mapControllers())[0].mapData.sectors).toEqual(['two'])
    expect(positions()).toHaveLength(2)
    source.version = '2'
    await map.mapControllers()
    expect(positions()).toHaveLength(3)
})

it('uses the external mapping on each request without calculating or caching positions', async () => {
    const data = fixture()
    const source = createMemoryStorage(data)
    const get = vi.spyOn(source, 'get')
    const positions = () => get.mock.calls.filter(([type]) => type === 'positions')
    const getMapData = vi.fn(() => new Map([['TEST_TWR', {airport: 'TEST', sectors: ['one'], positions: []}]]))
    source.getMapData = getMapData
    const atc = controller('TEST_TWR')
    await setup(data, [atc], {dataGet: source})
    expect((await map.mapControllers())[0].mapData.sectors).toEqual(['one'])
    getMapData.mockReturnValue(new Map([['TEST_TWR', {airport: 'TEST', sectors: ['two'], positions: []}]]))
    expect((await map.getAirportOwnership('TEST'))[0].mapData.sectors).toEqual(['two'])
    expect((await map.mapController(atc)).mapData.sectors).toEqual(['two'])
    expect(getMapData).toHaveBeenCalledTimes(3)
    expect(positions()).toHaveLength(0)
})

it('requires a developer-provided source when IndexedDB and localConfig are disabled', async () => {
    map = initOpenMapData({datafeed: () => ({controllers: [], atis: []})})
    await expect(map.init(fixture())).rejects.toThrow('dataGet')
})

it('falls back to the airport prefix for lettered approach callsigns and keeps exact sector matches', async () => {
    const data = fixture()
    data.data.positions.child.prefixes = ['EKDK_B']
    data.data.positions.parent.prefixes = ['EKDK']
    data.data.positions.other.prefixes = ['EKCH']
    data.data.positions.other.suffixes = ['APP']
    data.airports.EKCH = {...data.airports.TEST, icao: 'EKCH', resolvedPositions: []}
    const names = ['EKCH_W_APP', 'EKCH_O_APP', 'EKCH_P_APP', 'EKDK_B_CTR', 'EKDK__CTR']
    await setup(data, names.map(name => controller(name)))
    const result = await map.mapControllers()
    expect(result.map(item => item.mapData.positions)).toEqual([
        ['other'], ['other'], ['other'], ['child'], ['parent'],
    ])
    expect(result.slice(0, 3).map(item => item.mapData.sectors)).toEqual([['two'], ['two'], ['two']])
    expect(result[3].mapData.sectors).toEqual(['one'])
    expect((await map.getAirportOwnership('EKCH')).map(item => item.callsign)).toEqual(names.slice(0, 3))
})

it('keeps only the parent for a shared prefix and orders local controllers before sector owners', async () => {
    const data = fixture()
    data.data.positions.child.prefixes.push('BOS')
    const names = ['BOS_CTR', 'TEST_TWR', 'AAA_RMP', 'TEST_1_GND', 'TEST_DEL']
    await setup(data, names.map(name => controller(name)))
    expect((await map.mapControllers())[0].mapData.positions).toEqual(['parent'])
    expect((await map.getAirportOwnership('test')).map(item => item.callsign))
        .toEqual(['TEST_DEL', 'AAA_RMP', 'TEST_1_GND', 'TEST_TWR', 'BOS_CTR'])
    expect(map.getAirportCountry('TEST')).toBe('B')
    expect(map.getAirportCountry('ZZZZ')).toBeUndefined()
})

it('activates EVENT only for its configured owner and checks extension frequency and identifier boundaries', async () => {
    const data = fixture()
    const config = data.data.divisions.D.configuration
    const owner = {positions: [{id: 'parent'}], resolvedPositions: [{id: 'parent'}]}
    config.ownership = {EVENT: {sectors: {one: owner}, airports: {TEST: owner}}}
    config.extensions = [{frequencyRequired: true, suffixes: ['CTR'], mapping: [
        {identifier: 'BJE', frequency: 120.35, sectors: ['two']},
    ]}]
    const child = controller('BOS_11_CTR', ['EVENT BJE1 120.350 BJE 120.300'])
    await setup(data, [child])
    expect((await map.mapControllers())[0].mapData).toEqual({positions: ['child'], sectors: ['one']})
    child.text_atis = ['BJE 120.350']
    map.setDatafeed({controllers: [child], atis: []})
    expect((await map.mapControllers())[0].mapData.extended).toEqual({two: child.callsign})
    const parent = controller('BOS_CTR', ['EVENT'])
    const result = await map.mapController(parent)
    expect(result.mapData).toEqual({positions: ['parent'], sectors: ['one', 'two'], ownership: ['EVENT']})
    expect((await map.getAirportOwnership('TEST'))[0].callsign).toBe(child.callsign)
})

it('rebuilds the country index only after the external map version changes', async () => {
    const source = createMemoryStorage(fixture())
    source.countries = [{name: 'First', prefixes: ['TE']}]
    await setup(fixture(), [], {dataGet: source})
    expect(map.getAirportCountry('TEST')).toBe('First')
    source.countries = [{name: 'Second', prefixes: ['TE']}]
    expect(map.getAirportCountry('TEST')).toBe('First')
    source.version = '2'
    expect(map.getAirportCountry('TEST')).toBe('Second')
})

it('shows extension frequencies in MHz by sector without changing the controller frequency', async () => {
    const data = fixture()
    // The controller needs a known division, even if it has no sectors of its own.
    data.data.positions.extra = position('extra', 'EXTRA', [])
    const config = data.data.divisions.D.configuration
    config.extensionsDefaults = {showExtensionFrequency: 'when-in-atis'}
    config.extensions = [
        {frequencyRequired: true, mapping: [{identifier: 'ARL', frequency: 127.1, sectors: ['one']}]},
        {showExtensionFrequency: 'always', mapping: [{identifier: 'BJE', frequency: 120.35, sectors: ['two']}]},
    ]
    const atc = controller('EXTRA_CTR', ['ARL 127.100 BJE'])
    await setup(data, [atc], {cacheMapData: false})
    const mapped = await map.mapController(atc)
    expect(mapped.frequency).toBe(atc.frequency)
    expect(mapped.mapData.sectorFrequencies).toEqual({one: 127.1, two: 120.35})

    config.extensions[0].frequencyRequired = false
    atc.text_atis = ['ARL 127.200 BJE']
    expect((await map.mapController(atc)).mapData.sectorFrequencies).toEqual({two: 120.35})
    config.extensions[1].showExtensionFrequency = 'never'
    expect((await map.mapController(atc)).mapData.sectorFrequencies).toBeUndefined()
    config.extensions[0].frequencyRequired = true
    expect((await map.mapController(atc)).mapData.sectors).toEqual(['two'])
})

it('matches a position frequency in MHz against the three-decimal feed value', async () => {
    const data = fixture()
    data.data.positions.child.frequency = 120.35
    await setup(data, [controller('BOS_11_CTR')])
    expect((await map.mapControllers())[0].mapData.positions).toEqual(['child'])
    const different = {...controller('BOS_11_CTR'), frequency: '136.555'}
    expect((await map.mapController(different)).mapData.positions).toEqual(['parent'])
})

it('keeps the airport and positions of a modified controller in the middle of the feed', async () => {
    const data = fixture()
    data.airports.TEST.prefixes = ['BOS_11']
    data.data.positions.child.prefixes.push('bos_11')
    const child = controller('BOS_11_CTR')
    await setup(data, [controller('BOS_CTR'), child, controller('OTHER_CTR')])

    const modified = {...child, callsign: 'bos_11_ctr', name: 'Modified'}
    const mapped = await map.mapController(modified)
    expect(mapped.name).toBe('Modified')
    expect(mapped.mapData).toEqual({airport: 'TEST', positions: ['child'], sectors: ['one']})
    expect((await map.mapControllers())[1]).toEqual({...child, mapData: mapped.mapData})
})

it('loads only the requested sector and its competing positions for single-controller mapping', async () => {
    const data = fixture()
    const dataGet = createMemoryStorage(data)
    const get = vi.spyOn(dataGet, 'get')
    const child = controller('BOS_11_CTR')
    map = initOpenMapData({dataGet, datafeed: () => ({controllers: [child, controller('BOS_CTR'), controller('OTHER_CTR')], atis: []})})
    await map.init()
    expect((await map.mapController(child)).mapData.sectors).toEqual(['one'])
    expect(get.mock.calls.filter(([type]) => type !== 'airports')).toEqual([
        ['positions', ['parent', 'child']],
        ['sectors', ['one']],
        ['divisions', ['D']],
        ['positions', ['parent']],
    ])
    get.mockClear()
    await map.mapControllers()
    expect(get).toHaveBeenCalledWith('positions', ['parent', 'child', 'other'])
    expect(get).toHaveBeenCalledWith('sectors', ['one', 'two'])
})

it('uses runway overrides, ATIS and the default sector, and applies UTC filters across midnight', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-05T00:30:00Z'))
    const data = fixture()
    const {one, two} = data.data.sectors
    one.runwayConfigs = [{airport: 'TEST', runway: '09L'}]
    one.timeConfigs = [{start: {dateIndex: 7, hour: 23}, end: {dateIndex: 1, hour: 1}}]
    two.runwayConfig = [{airport: 'TEST'}]
    const runwayConfig = vi.fn<(icao: string) => string[] | undefined>(() => undefined)
    const atis = [{...controller('TEST_A_ATIS', ['ARRIVAL RWY 09L']), atis_code: 'A'},
        {...controller('TEST_D_ATIS', ['DEP RWY 27R']), atis_code: 'B'}]
    await setup(data, [controller('BOS_11_CTR')], {runwayConfig, cacheMapData: false}, atis)
    expect(await map.getActiveRunways('TEST')).toEqual(['09L', '27R'])
    runwayConfig.mockClear()
    expect((await map.mapControllers())[0].mapData.sectors).toEqual(['one'])
    expect(runwayConfig).toHaveBeenCalledTimes(1)
    expect((await map.mapControllers({runwayConfig: {TEST: []}}))[0].mapData.positions).toEqual([])
    atis.length = 0
    expect(await map.getActiveRunways('TEST')).toEqual([])
    two.runwayConfig = [{airport: 'TEST', runway: '27'}]
    expect(await map.getActiveRunways('TEST')).toEqual(['09L'])
    vi.setSystemTime(new Date('2026-01-05T01:00:00Z'))
    expect((await map.mapControllers())[0].mapData).toEqual({positions: [], sectors: []})
})

it('does not infer airport ownership from a position prefix that happens to equal the ICAO', async () => {
    const data = fixture()
    data.airports.TEST.resolvedPositions = []
    data.data.positions.child.prefixes = ['TEST']
    data.data.sectors.one.runwayConfigs = [{airport: 'TEST', runway: '27'}]
    await setup(data, [])
    expect(await map.getActiveRunways('TEST')).toEqual([])
    data.airports.TEST.resolvedPositions = [{id: 'child'}]
    expect(await map.getActiveRunways('TEST')).toEqual(['27'])
})

function volume(id: string, from: number, to: number, x = 0): VolumeCompiled {
    return {
        id, type: 'Feature',
        properties: {floor: {unit: 'FL', value: from}, ceiling: {unit: 'FL', value: to}},
        geometry: {type: 'Polygon', coordinates: [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]]},
    }
}

it('resolves shared geometry and filters by height before falling back to the full range', async () => {
    const data = fixture()
    const low = volume('low', 0, 10)
    const high = volume('high', 10, 20)
    high.properties.floor = {unit: 'm', value: 304.8}
    high.geometry = null
    high.properties.geometryFromVolume = 'low'
    data.volumes = {low, high, full: volume('full', 0, 999)}
    data.data.sectors.one.volumes = ['full', 'low', 'high', 'high']
    await setup(data, [])
    const get = (altitude: number | null, all = false) => map.getVolumesForSector('one', {altitude, all})
    expect((await get(null)).features[0].id).toBe('full')
    expect((await get(0)).features[0].id).toBe('low')
    expect((await get(1000)).features[0]).toEqual({...high, geometry: low.geometry})
    expect((await get(2000)).features).toEqual([])
    expect((await get(null, true)).features).toHaveLength(3)
    low.geometry = null
    low.properties.geometryFromVolume = 'high'
    await expect(get(0)).rejects.toThrow('Circular')
    low.properties.geometryFromVolume = undefined
    await expect(get(0)).rejects.toThrow('Empty geometry')
})

it('uses the active ownership volume override and preserves the original owner as a backup', async () => {
    const data = fixture()
    data.volumes = {one: volume('one', 0, 999), event: volume('event', 0, 999)}
    data.data.divisions.D.configuration.ownership = {
        EVENT: {sectors: {one: {positions: [{id: 'parent'}], resolvedPositions: [{id: 'parent'}], volumes: ['event']}}},
    }
    const parent = controller('BOS_CTR', ['EVENT'])
    const controllers = [parent, controller('BOS_11_CTR')]
    await setup(data, controllers)
    expect((await map.mapControllers()).map(item => item.mapData.sectors)).toEqual([['one', 'two'], ['one']])
    const get = () => map.getVolumesForSector('one', {altitude: null})
    expect((await get()).features[0].id).toBe('event')
    parent.text_atis = []
    map.setDatafeed({controllers, atis: []})
    expect((await get()).features[0].id).toBe('one')
})

it('uses FL000–999 only for an overview or when there are no detailed layers', async () => {
    const data = fixture()
    data.volumes = {full: volume('full', 0, 999), lower: volume('lower', 0, 100), upper: volume('upper', 100, 999)}
    data.data.sectors.one.volumes = ['full', 'lower', 'upper']
    await setup(data, [])
    const get = async (altitude: number | null) => (await map.getVolumesForSector('one', {altitude})).features.map(f => f.id)
    expect(await get(null)).toEqual(['full'])
    expect(await get(-50)).toEqual(['lower'])
    expect(await get(10000)).toEqual(['upper'])
    expect(await get(100000)).toEqual(['upper'])
    data.data.sectors.one.volumes = ['full']
    expect(await get(100000)).toEqual(['full'])
})

it('combines on demand, shares concurrent work and invalidates the cache for changed geometry', async () => {
    const data = fixture()
    data.volumes = {a: volume('a', 0, 10), b: volume('b', 10, 20, 2)}
    data.data.sectors.one.volumes = ['a', 'b']
    const setCachedData = vi.fn()
    await setup(data, [], {combinedOptions: {useWorker: false, setCachedData}})
    const get = (combined: boolean) => map.getVolumesForSector('one', {altitude: null, combined})
    expect((await get(false)).features).toEqual([])
    const [first, second] = await Promise.all([get(true), get(true)])
    expect(first).toEqual(second)
    expect(first.features[0].geometry.type).toBe('MultiPolygon')
    expect(setCachedData).toHaveBeenCalledTimes(1)
    data.volumes.b.geometry = volume('b', 10, 20, 1).geometry
    expect((await get(true)).features[0].geometry.type).toBe('Polygon')
    expect(setCachedData).toHaveBeenCalledTimes(2)
})
