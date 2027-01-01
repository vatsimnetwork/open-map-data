import {combineVolumes, type RenderVolume} from "./combine.ts";
import {OpenMapDataError} from "./error.ts";
import type {Job, Result} from "./worker-entry.ts";

interface WorkerHandle {
    postMessage: (job: Job) => void
    terminate: () => void
}

interface PendingJob {
    job: Job
    resolve: (volume: RenderVolume) => void
    reject: (error: unknown) => void
}

export class CombinedWorker {
    private worker?: WorkerHandle
    private starting?: Promise<void>
    private timer?: ReturnType<typeof setTimeout>
    private nextId = 0
    private pending = new Map<number, PendingJob>()
    private destroyed = false

    /** Starts the shared worker on demand and posts a job with a unique ID. Runs the union locally if no worker is available. */
    async run(sectorId: string, volumes: RenderVolume[]) {
        clearTimeout(this.timer)
        if (!this.worker) {
            this.starting ??= this.start().finally(() => { this.starting = undefined })
            await this.starting
        }
        if (this.destroyed) throw new OpenMapDataError('Combined worker destroyed')
        if (!this.worker) return combineVolumes(sectorId, volumes)

        return new Promise<RenderVolume>((resolve, reject) => {
            const job = {id: ++this.nextId, sectorId, volumes}
            this.pending.set(job.id, {job, resolve, reject})
            try {
                this.worker!.postMessage(job)
            } catch {
                this.fallback()
            }
        })
    }

    /** Creates a Web Worker in the browser or a Node.js worker thread and registers response and error handlers. */
    private async start() {
        try {
            if (typeof window !== 'undefined') {
                const worker = new Worker(new URL('./worker-entry.mjs', import.meta.url), {type: 'module'})
                worker.onmessage = event => this.finish(event.data)
                worker.onerror = () => {
                    if (this.worker === worker) this.fallback()
                }
                this.worker = worker
            } else {
                const {Worker} = await import('node:worker_threads')
                if (this.destroyed) return
                // The CLI runs TypeScript directly, while the package ships a separate ESM entry.
                const url = new URL(import.meta.url.endsWith('.ts') ? './worker-entry.ts' : './worker-entry.mjs', import.meta.url)
                const worker = new Worker(url)
                worker.on('message', result => this.finish(result))
                worker.on('error', () => {
                    if (this.worker === worker) this.fallback()
                })
                worker.on('exit', () => {
                    if (this.worker === worker) this.fallback()
                })
                this.worker = worker
            }
        } catch {
            // CSP or an unavailable worker runtime can prevent startup.
            this.worker = undefined
        }
    }

    /** Resolves or rejects the pending job by ID and starts the idle timer when the queue is empty. */
    private finish(result: Result) {
        const pending = this.pending.get(result.id)
        if (!pending) return
        this.pending.delete(result.id)
        if ('error' in result) pending.reject(new OpenMapDataError(result.error))
        else pending.resolve(result.volume)
        if (!this.pending.size) this.timer = setTimeout(() => this.stop(), 30000)
    }

    /** Cancels the idle timer and terminates the worker. The next request can start a new one. */
    private stop() {
        clearTimeout(this.timer)
        this.worker?.terminate()
        this.worker = undefined
    }

    /** Runs all pending jobs on the current thread after a worker failure. */
    private fallback() {
        this.stop()
        for (const {job, resolve, reject} of this.pending.values()) {
            try {
                resolve(combineVolumes(job.sectorId, job.volumes))
            } catch (error) {
                reject(error)
            }
        }
        this.pending.clear()
    }

    /** Terminates the worker and rejects unfinished jobs when the instance is destroyed. */
    destroy() {
        this.destroyed = true
        this.stop()
        for (const job of this.pending.values()) job.reject(new OpenMapDataError('Combined worker destroyed'))
        this.pending.clear()
    }
}
