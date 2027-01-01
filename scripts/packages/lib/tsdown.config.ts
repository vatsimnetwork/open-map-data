import {defineConfig} from 'tsdown';

export default defineConfig({
    entry: ['src/index.ts'],
    outDir: 'dist',
    tsconfig: true,
    outputOptions: {
        format: 'esm'
    },
    deps: {
        neverBundle: ['@turf/turf', 'defu']
    }
});