import {combineVolumes, type RenderVolume} from "./combine.ts";

export interface Job {
    id: number
    sectorId: string
    volumes: RenderVolume[]
}

export type Result = {id: number, volume: RenderVolume} | {id: number, error: string}

/** Combines the volumes in the worker and returns the result or error message with the request ID. */
function processJob(job: Job): Result {
    try {
        return {id: job.id, volume: combineVolumes(job.sectorId, job.volumes)}
    } catch (error) {
        return {id: job.id, error: String(error)}
    }
}

if (typeof self !== 'undefined') {
    self.onmessage = (event: MessageEvent<Job>) => self.postMessage(processJob(event.data))
} else {
    const {parentPort} = await import('node:worker_threads')
    parentPort!.on('message', (job: Job) => parentPort!.postMessage(processJob(job)))
}
