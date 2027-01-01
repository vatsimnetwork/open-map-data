import {defineConfig} from 'tsdown';

export default defineConfig({
    entry: {index: 'src/index.ts', 'worker-entry': 'src/utils/worker-entry.ts'},
    outDir: 'dist',
    tsconfig: true,
    outputOptions: {
        format: 'esm'
    },
    deps: {
        neverBundle: ['defu', 'dexie'],
        alwaysBundle: ['@turf/turf']
    }
});
