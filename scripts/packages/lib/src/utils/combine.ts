import {union} from "@turf/turf";
import type {Feature, MultiPolygon, Polygon} from "geojson";
import type {VolumeCompiled, VolumePropertiesCompiled} from "shared/types";
import {OpenMapDataError} from "./error.ts";

export type Geometry = Polygon | MultiPolygon
export type RenderVolume = Feature<Geometry, VolumePropertiesCompiled> & {id: string}

export function combineVolumes(sectorId: string, volumes: RenderVolume[]): RenderVolume {
    const geometry = volumes.length === 1
        ? volumes[0].geometry
        : union({type: 'FeatureCollection', features: volumes})?.geometry
    if (!geometry?.coordinates.length) throw new OpenMapDataError('Empty combined geometry for ' + sectorId)

    return {
        type: 'Feature',
        id: sectorId,
        geometry,
        properties: {floor: {unit: 'FL', value: 0}, ceiling: {unit: 'FL', value: 999}},
    }
}

export function hasGeometry(volume: VolumeCompiled): volume is RenderVolume {
    const geometry = volume.geometry
    if (!geometry?.coordinates.length) return false
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates
    return polygons.every(polygon => polygon.length && polygon.every(ring => ring.length >= 4))
}
